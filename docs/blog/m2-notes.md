# M2 notes: catalogue, inventory and orders

Raw notes for a blog post, collected while building. The structure for each problem: symptom, cause, fix, lesson.

## Money without floating point

`19.99 * 100` is `1998.9999999999998` in JavaScript, so the obvious way to turn a typed price into cents is wrong. `parseMoney` never multiplies: it splits the text at the decimal point, pads the fraction to the currency's number of decimals, and reads the digits as one integer ("19" + "99" → 1999). Anything it can't read exactly (a sign, an exponent, a thousands separator, a third decimal in dollars) is an error to show, never something to round.

Formatting has the same trap in reverse: `minor / 100` brings floats back. `Intl.NumberFormat.format` also accepts a decimal _string_ and formats it exactly, so `formatMoney` builds "19.99" from the integer and hands Intl the string. A test round-trips amounts up to the cap through text for every supported currency.

The number of decimals per currency is a table in the shared package, not asked of `Intl`: Intl follows CLDR's display rules, which differ from ISO 4217's minor units for a few currencies, and the browser and Node can ship different ICU versions.

A small surprise in the tests: Intl writes "KWD 1,000…" with a non-breaking space after the code, so the expected string needs `\u00a0`.

## Ten requests for five mugs

The stock rule is "never below zero, never below what orders have reserved". Reading the variant, checking, then saving is a race: two requests both read 1 in stock and both save 0, and the shop has sold a mug it doesn't have. The fix is to make the check part of the write. The update's filter says "only if `onHand + delta >= 0` and `onHand + delta >= reserved`" (an `$expr`), and MongoDB applies a single-document update atomically, so the second request matches nothing. (Inside a transaction, as here with the ledger entry, two writers to the same document get a write conflict instead; the transaction helper retries, and the retry sees the new stock and matches nothing.) No match means a 409 `INSUFFICIENT_STOCK` (or a 404, if the variant doesn't exist; one extra read tells them apart, only on the failure path).

The test fires ten "-1" adjustments at once at a variant with five in stock: exactly five succeed, five get a 409, stock ends at 0 and the ledger entries add up to 0.

## Fifty checkouts for the last mug

The adjustment fix above carries over to orders, with two more problems: an order has several lines, and stock is held, not sold, until the order is paid. Each variant has `onHand` and `reserved`; placing an order runs "add q to `reserved`, only if `onHand - reserved >= q`" for every line, in one transaction with the order, its number and the ledger entries. If one line is short, the whole transaction aborts: nothing is reserved and no order number is used up.

The test starts 50 checkouts at once for a mug with one left. Exactly one gets an order; 49 get `409 OUT_OF_STOCK`; `reserved` is 1; there is one order, and the ledger adds up. In the in-memory replica set the whole race takes under half a second, including MongoDB's write-conflict retries.

Two details matter with several lines. Lines are reserved in the same order (by variant id) whatever order the customer added them in, so two orders for "mug + tee" and "tee + mug" take their locks alike; a second test sends both orders, 20 at once, at 3 mugs and 3 tees, and exactly 3 succeed. And the error tries every line before giving up, so it can say "TEE: only 1 available, CAP: sold out" instead of making the customer find out one item at a time.

How we knew the tests prove something: with the "only if available" condition deleted, five tests failed, both races among them.

## Two safety nets, and a test for each

Every status change is a conditional update: "set status to paid, only if it is still pending". Of a payment and a cancellation racing, one matches and the other gets `INVALID_TRANSITION`. To check the test, the condition was deleted, and the pay-against-cancel race still passed. The reason: the stock update has its own guard (release a reservation only if `reserved >= q`), and the second change tripped it. Good to have two nets, but it meant no test showed the status condition on its own. A race where no stock moves (fulfil against refund, from paid) does: without the condition both "succeed", and the new test fails every time. Lesson: when deleting a safety check doesn't fail a test, find out what caught it before trusting the test.

## A secret in the address, but not in the path

A customer who checks out gets a private link to their order. The plan was `GET /api/shop/:slug/orders/:token`, the natural REST shape. Then a look at the request logger: it records every request's path (without the query string, which was already known to carry secrets). A token in the path would sit in our logs, in Vercel's, and in any proxy's. So the link the customer keeps is `/shop/:slug/order#token=…`: the fragment after `#` never leaves the browser. The page then sends the token in a `POST` body. It's a read sent as a POST, which is less pure REST, but the secret is never written down anywhere it shouldn't be. Lesson: "where does this string end up?" is worth asking for every secret, including the boring places like access logs.

## A back link to the wrong list

The order page's "← Orders" link took you to the products. The link was `to=".."`, which React Router resolves by the route tree, not the URL: the order pages are declared as siblings under the shop (`orders`, `orders/new`, `orders/:orderId`), so the parent of `orders/:orderId` is the shop itself, `/orgs/:orgId`, and a shop opens on its products. The product page's "← Products" had the same bug and worked by luck, because the products happen to be where a shop opens.

The fix is `relative="path"`, which removes one URL segment instead. The end-to-end test caught it; a unit test of the page wouldn't have, because the link's target is decided by the router configuration. Lesson: "go up one" has two meanings in nested routing, and the default one depends on how the routes are declared, not on what the address bar shows.

## Search without a search engine

A `$regex` like `/blu/i` on the name can't use an index well, and Atlas Search isn't in the local Docker MongoDB. Each product stores its name as lowercased words (`searchTokens`, a multikey index). Each typed term becomes an anchored, escaped `^term` regex on that array, which is an index range scan. "blu shi" finds "Blue T-shirt"; "lue" doesn't, by design. Escaping matters: a search for `.*` or `(` must be text, not a pattern, and a test checks both.

## A search box that fights the Back button

The list's filters live in the URL, and the search box updates the URL after a 300 ms pause. The first draft (caught in review, before it shipped) kept what was typed in state and pushed it to the URL whenever the two differed. Press Back, and the URL's `q` changes to the old search; the state still holds the new text, they differ, so the effect pushes the new text straight back: Back appears to do nothing.

The fix is to tell the two directions apart. The component remembers the last `q` it saw in the URL; when the URL's `q` changes to something it didn't type, the box takes the URL's value. Only then does typing push to the URL. React's "adjust state when a prop changes" pattern (set state during render, guarded by the previous value) does this without an extra effect.

## Signing the size into an upload URL

A presigned upload URL is permission to write one object. If only the URL is signed, the holder can upload anything of any size to that key. SigV4 can sign headers too, and a header that is signed must arrive with exactly that value; so the API signs `Content-Type` and `Content-Length` into the URL, and storage refuses a different file before a byte is stored. The catch: `aws4fetch` deliberately leaves those two headers out of its signatures (for normal requests they are often changed in transit), so they are only signed with `allHeaders: true`. A test against RustFS uploads one byte too many, and the wrong type, and expects a 403 for each.

The API still checks the stored object afterwards (size, type and the first bytes, the "magic number"), because the type a browser declares is just the file's extension: an HTML page renamed `photo.png` arrives as `image/png`.

## A test header that broke uploads

Image uploads worked when replayed with Node's `fetch`, but failed in the Playwright test with a bare "Failed to fetch". The trace showed the cause: the test fixture added a made-up `X-Forwarded-For` header to every request, so each test looks like a different visitor to the rate limiter. A cross-origin `PUT` with an extra header first sends a CORS preflight asking whether that header is allowed. Storage's CORS rules allow `Content-Type` only, so the browser stopped the upload.

Real users never send that header, so the bug was in the test, not the app. The fix was to add the header only to requests for our own `/api/` (a Playwright `route` on the browser context instead of `extraHTTPHeaders`). Lesson: test-only plumbing that applies "to everything" can change what is being tested; scope it to where it is needed.

## A schedule every 15 minutes on a free plan

Two jobs need a clock: releasing checkout holds nobody paid for, and deleting abandoned uploads. Neither is needed for correctness (a hold is released the moment someone else needs the stock), but on a quiet shop an abandoned checkout would show an item as sold out until the next visitor's request. Vercel Cron on the free plan runs at most once a day; a 30-minute hold released up to 24 hours late is a poor backstop. Checking the docs again before building turned up Vercel Schedules, a newer feature in beta that allows every 15 minutes on the free plan, still sending the `CRON_SECRET` bearer token. Going with a beta was acceptable for two reasons: nothing breaks if a run is missed (the on-demand release still works), and the PR's preview deployment proves Vercel accepts the configuration before it reaches production. The docs also warn that a run can be delivered twice and is never retried, so both jobs were already written to be safe to repeat, and a test runs maintenance twice in a row. Lesson: re-read the platform docs at the moment of building, not at design time; the best option here didn't exist in the design note's first draft.

## Where the bundle's weight really is

Vite had warned since PR 4 that the dashboard's one JavaScript file was over 500 kB. Splitting every page into its own chunk (React Router's `lazy`) was the plan, and it worked, but it only took 553 kB down to 472 kB. Weighing the main chunk by package, from its source map, showed why: react-dom 44%, react-router 20%, zod 19%, TanStack Query 7%, and our own pages about 6%. Splitting pages can only move that 6%. The split is still worth having (a customer on a shop page no longer downloads the dashboard's pages), but the warning was really about libraries, and the next step would be replacing one of them. Lesson: measure what a bundle is made of before optimising it; the obvious fix may be aimed at the smallest part.

## One typo, whole API down

After the image settings went into Vercel, the dashboard showed "Loading…", then "The server could not be reached", over and over. `vercel logs` showed why: every request crashed with `InvalidEnvError: S3_REGION: Must be a region like us-west-004`. One mistyped value for an optional feature stopped sign-in, the catalogue, orders and even `/api/ready`. "Fail fast on bad config" was the rule from M0, and it is right for settings the API cannot work without (the database, the token secret). For a feature the API already knows how to run without, it turned a broken upload button into a full outage.

The fix splits the settings in two. Required settings still stop the process. The five `S3_*` settings are now checked as a group with three outcomes: all unset means **off**, all valid means **on**, and anything else means **misconfigured**. A misconfigured feature is logged as an error naming the variables (never their values), image uploads answer 503 as when it is off, and `/api/ready` reports `features: { images: "misconfigured" }` so the problem is visible without reading logs. Values are also trimmed now, since a pasted value with a trailing newline is an easy mistake in a dashboard form.

Fixing the value didn't end it: the redeploy failed to build, with `ERR_PNPM_UNEXPECTED_VIRTUAL_STORE`, because Vercel restored a cached `node_modules` laid out by an older pnpm setup. `VERCEL_FORCE_NO_BUILD_CACHE=1` on the API project makes every build install from scratch; it costs some seconds per build and removes a failure that only shows up at the worst moment. Lesson: decide for each setting what a bad value should break, and make the answer "only the feature it belongs to" wherever the app can run without it.

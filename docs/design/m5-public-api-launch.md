# M5 design note: Public API, hardening and launch

- **Status:** Accepted
- **Date:** 2026-12-16
- **Related ADRs:** [0027 API keys](../adr/0027-api-keys.md), [0028 rate limits](../adr/0028-public-api-rate-limits.md), [0029 public API](../adr/0029-public-api.md), [0030 public demo](../adr/0030-public-demo.md), [0031 error monitoring](../adr/0031-error-monitoring.md)

## Goal

Stockroom can be used by other programs, can be shown to anyone, and has been checked for what goes wrong in public. M5 is done when:

1. A shop makes an API key with chosen rights, and a program uses it to read the catalogue, place an order and fulfil it. Sending the same request twice creates one order.
2. No key or shop can use more than its share, also right at the edge of a minute.
3. The API's documentation is made from the code and can't drift from it.
4. A visitor opens the dashboard with one click, sees a shop that looks real, and can't change it or learn anything about other visitors.
5. The dashboard and the shop look like one finished product, on a phone and on a desktop, and can be used with a keyboard and a screen reader.
6. The threat model covers the whole system, dependencies are checked on every pull request, and unexpected errors reach the owner.
7. A load test shows where the limits are, with numbers and at least one improvement measured before and after.
8. The README explains the project in two minutes, with a diagram and pictures.

## Out of scope

- Refunds, images, imports and webhook settings through the public API (ADR 0029).
- Apps that act for many shops (OAuth).
- Two-factor sign-in, a custom domain, live payments.
- Translations of the interface.

## What we found before designing (checked 2026-12-16)

- **Vercel allows load tests only on its Enterprise plan, agreed in advance.** So the load test runs on a development machine, against the production build with MongoDB and Redis in Docker. It answers "where is the bottleneck, and did the change help". It can't say how many requests per second the live site takes, and the write-up will say so.
- **Known vulnerabilities in our dependencies: 6, none reachable in production.** One critical and two others are in the MongoDB driver that the in-memory test database brings along; production uses 7.9.1, which has the fixes. The rest are in packages inside `@vercel/queue`, which doesn't give them anything a user typed. Updated or overridden in PR 4, and checked on every pull request from then on.
- **Runtime logs last one hour** on the free plan, and log forwarding needs a paid one (ADR 0031).
- **The IETF rate limit headers are still a draft** (version 12, November 2026), so we send the common `X-RateLimit-*` ones (ADR 0028).
- **zod turns its own schemas into JSON Schema** in the 2020-12 dialect, which is what OpenAPI 3.1 uses.
- **The demo's reset leaves old data behind.** It deletes the shop, members and invites, which was everything in M1. Products and orders came later. Fixed with the new demo (PR 6).

## How a public API request is handled

```text
POST /api/v1/orders            Authorization: Bearer srk_…    Idempotency-Key: 7c1e…
  1. key: right form and check characters?          no -> 401, nothing else is asked
  2. key: known, not revoked, not expired?          no -> 401, never existed: counted against the IP address
  3. shop: under 60 a minute and 5,000 a day?       no -> 429 with Retry-After
  4. key: has the scope orders:write?               no -> 403 INSUFFICIENT_SCOPE, names the scope
  5. tenant context of the key's shop (ADR 0012)
  6. body checked by the schema that is also the documentation
  7. one transaction: idempotency record + order + reserved stock + event (ADR 0023)
  8. answer, with X-RateLimit-* headers
```

## Data model

- **`apiKeys`** (tenant-scoped): `{ orgId, name, prefix, hash, scopes, createdBy, createdAt, expiresAt, lastUsedAt, revokedAt }`. Unique index on `hash`. Finding a key by its hash happens before the shop is known, so it is one of the few lookups outside a tenant context, in one function.
- **`apiUsage`** (tenant-scoped, one per shop): `{ orgId, recent, day, usedToday }`: the times of the last requests (at most 60) and the day's count (ADR 0028).
- **`idempotencyRecords`** (tenant-scoped, deleted after 24 hours): `{ orgId, key, requestHash, body }`, unique on `(orgId, key)`.
- **Who did it:** `actorUserId` in the audit log, order history and stock ledger gets a neighbour, `actorKeyId`. At most one of them is set.
- **`sessions`** gets `demo: true` for demo sessions.
- **New problem codes:** `INSUFFICIENT_SCOPE`, `API_KEY_LIMIT`, `IDEMPOTENCY_KEY_REQUIRED`, `IDEMPOTENCY_KEY_REUSED`, `DEMO_READ_ONLY`.
- **New setting:** `SENTRY_DSN` (optional).

## The visual design

Today's pages are plain on purpose: working first. PR 5 and PR 6 give them one look.

- **You choose the direction.** PR 5 starts with two or three looks for the same two pages (orders and the public shop), as pictures, before anything is rebuilt.
- **Tokens first:** colours, type sizes, spacing, corners and shadows are defined once in Tailwind's `@theme`, and the shared components use them. Pages then mostly change by using the components.
- **Still no component library.** The components are few, and building them shows more than importing them.
- **Every state is designed:** empty, loading, error, and too much (long names, 20 order lines).
- **Checked by machine:** Playwright runs axe on each main page, and takes the pages at phone and desktop width. Nothing may scroll sideways on a phone.
- **The front page for visitors** says what Stockroom is and offers the demo, instead of a sign-in form.

## Testing

- **Keys:** shown once; only the hash in the database; wrong, expired and revoked keys give the same answer; each route refuses a key without its scope (a test walks the route list); another shop's data is "not found".
- **Limits:** a burst across the edge of a minute, 50 requests at once, the daily quota, a blocked shop that costs no database call.
- **Idempotency:** the same order sent 20 times at once creates one; a changed body is refused; a crash before the commit leaves neither order nor record.
- **Documentation:** routes and document match both ways; every answer in the tests fits its schema; the document passes an OpenAPI checker once per change.
- **Demo:** every route that isn't `GET` is refused; a real name entered at checkout never appears; the nightly reset touches no other shop.
- **Error reports:** an error stuffed with a cookie, a key and an email comes out without them.
- **Playwright:** make a key, use it with a plain HTTP client, see the order in the dashboard, revoke the key, and be refused; look around the demo.
- **Load test (k6, in Docker):** browsing the shop, many buyers for few items (never oversold), and the public API at its limit.

## Plan (one PR each)

1. **This note and ADRs 0027 to 0031.**
2. **API keys and limits:** keys, their page in the dashboard, `/api/v1` with the read routes, the sliding window and the quota.
3. **Writing through the API:** orders and stock with idempotency, the OpenAPI document, `/developers`.
4. **Hardening:** dependencies and their check in CI, error reports, the complete threat model, a review of every route for size limits, injection and roles.
5. **Visual design, part 1:** the look you choose, the tokens and components, the dashboard.
6. **Visual design, part 2, and the demo:** the shop, the front page, the demo session, sample data and its nightly reset.
7. **Load test:** scenarios, results, and an improvement with numbers.
8. **Launch:** README with diagram and pictures, production checks, blog notes, M5 closed.

## Risks

- **The free allowances.** The public API and the demo both invite traffic. The quota, the missing live stream and the one-hour sessions keep them small, and Vercel pauses the project rather than sending a bill.
- **The redesign touches every page.** The Playwright journeys find elements by role and label, not by looks, so they should keep passing, and they are what tells us if a page broke.
- **Anonymous visitors behind the sign-in** (ADR 0030) come after the hardening PR.

## Decisions made while building

- **PR 2: API requests are counted in MongoDB, not Redis, and exactly.** Checking Upstash's billing showed that a script costs one command plus one for each command inside, so the planned design would have used up the month's allowance with one busy shop, and sign-in with it. ADR 0028 is rewritten, ADR 0013's numbers are corrected.
- **PR 2: only the two reading scopes can be chosen.** The writing ones come with the routes that need them (PR 3), so no key gets a right before it means something.
- **PR 3: the key is claimed before the stock, not after.** Both are in one transaction, so the order seemed not to matter. It does: with the last unit, the second of two equal requests found the stock taken by its own twin and answered "sold out" for an order that exists. A test sends 20 at once.
- **PR 3: only successes are remembered.** An error undoes the transaction, record included, so the same key may try again when there is stock.
- **PR 3: paying, fulfilling and cancelling need no `Idempotency-Key`.** The order's status already says whether it happened, so a repeated request gets the order as it is.
- **PR 4: Sentry's SDK sends more than its settings suggest.** A bare test event held the computer's name. So the event is built new from a list, and the tests read the bytes that leave.
- **PR 4: the routes are asked, not listed.** The access test takes the routes from the router. The written rules are then compared with it, so neither can fall behind.
- **PR 5: the look.** Three looks were drawn for the orders page and the shop ("Ledger", "Night shift", "Market"). Chosen on 2026-12-17: Ledger's layout (side menu, dense table, status chips) with Market's green and its orders grouped by day for the dashboard, and the Market look for the shop (PR 6).
- **PR 5: no downloaded font.** The system's own font looks close to the drawings, costs no download, and needs no request to a font service or change to the CSP.
- **PR 5: the machine check found three real problems on its first runs.** Grey secondary text was 4.4:1 on the new grey page (it had passed on white), so it is one step darker everywhere. Two tables could make a phone scroll sideways, so every table now sits in `DataTable`, which scrolls inside its panel. Links inside sentences were told apart by colour only, so they are underlined (`TEXT_LINK`); links alone in a table cell are not. A fourth showed only in CI: Linux's fallback font is wider than Windows', and the order's heading row (number, status, "Updates every 30 seconds") could not wrap, so a phone scrolled 4 pixels sideways. Heading rows now wrap.
- **PR 5: no colour fades for people who ask for less motion.** axe once caught a button halfway through its fade. The test now asks for reduced motion, and the page honours it for everyone who does.
- **PR 5: the status filter on orders is a row of chips,** a group of buttons that each say whether they are pressed, so every status is one click and a screen reader hears which is chosen. Products keep their selects: they have three filters.
- **PR 6: a demo visitor may still sign up or sign in.** ADR 0030 allowed two changes (refresh and sign-out). A visitor who presses "Create your own account" sends the sign-up request with the demo's cookies, and would have been refused. The routes for signed-out people never act as the visitor's account, so they are allowed too (amendment in ADR 0030).
- **PR 6: the rule sits between two groups of routes, not in front of all of them.** The shop, the public API, the scheduler and Stripe's webhook never read a session, and a visitor buying from the demo shop sends the demo's cookies with the checkout. So those routes come first, and the rule stands in front of auth, sessions and organisations.
- **PR 6: search goes by order number only in the demo.** Masked emails would not have been enough: searching for an address and getting a result says that person ordered.
- **PR 7: measured before changing.** The first guess was the hold release that runs before every shop list. Timing each step and a CPU profile under load showed otherwise: building Mongoose documents was the largest single cost, so lists read plain data. 16% more lists a second, 3 runs each way ([load/README.md](../../load/README.md)).
- **PR 7: a plain read gets no defaults.** A variant saved before `archivedAt` existed would have counted as archived and vanished from the shop. Missing fields are read with their defaults, and a test saves data the way an older version did.
- **PR 7: the load test trusts made-up client addresses.** Otherwise one machine's address would hit the per-address limits and the test would measure the limits, not the API. Only for the test's own API process.
- **PR 6: the nightly reset is a step of the 15-minute maintenance run**, not a schedule of its own (Hobby allows few). The shop's `demoResetAt` makes it due once a day after 03:00 UTC; claiming it is one conditional update, and a failure gives the claim back. Sample orders are placed and moved through the real services at the times they claim, so the ledger, history and audit log agree; only the order's own timestamps are set afterwards.
- **PR 6: no fixed address for the demo shop.** Anyone could already own a shop called "Demo Shop", whose address would then be taken. The front page doesn't need one: the visitor's membership carries it, and the banner links to it.
- **PR 6: the shop's own parts, on the same tokens.** Pill buttons and fields, round pictures and a picture corner and tints in `@theme`; the dashboard's parts are untouched. A product without a picture gets a tint chosen by its id and its first letter, so a new shop looks finished.
- **PR 6: what axe found in the shop.** Buttons showed "Add to cart" but were named "Add Mug to cart", which doesn't contain the words on them, so voice control ("click Add to cart") couldn't find them (WCAG 2.5.3). They are now "Add to cart: Mug", and the cart link "Cart 2 items". Hidden text inside the button didn't work: Chrome reads text that is positioned off-screen as a separate block, so the name came out as "Add to cart : Mug".
- **PR 6: two Tailwind classes for the same thing are a bug.** `w-full` in a shared input style and `w-24` on one input: which wins depends on the order of the generated CSS, not of the class list. The shop's input style has no width; each use sets one.

- **PR 8: every number in a results table comes from one run.** The first load test write-up took the refusals' time from a run whose check had failed. The full test was run again, and the table now has only that run's numbers.

## What you needed to decide

Answered on 2026-12-16: the ADRs are accepted, the packages approved, and Sentry is wanted.

1. **Are the ADRs right for you?** The most important choices: no refunds through the API, 60 requests a minute and 5,000 a day per shop, and customer names hidden in the demo.
2. **New dependencies:** `@sentry/node` and `@sentry/browser` (ADR 0031), and `@axe-core/playwright` for tests only (MPL-2.0, checks accessibility).
3. **A Sentry account** (free, needed in PR 4). Without one, the code is built and stays off.

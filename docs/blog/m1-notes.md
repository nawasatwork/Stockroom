# M1 notes: auth, organisations and roles

Raw notes for a blog post, collected while building. The structure for each problem: symptom, cause, fix, lesson.

**If this becomes one post, it's about tenant isolation.** Three of the notes below are the same lesson from different sides: a rule enforced in one central place is only as good as the edge cases it misses. A Mongoose query is lazy, so it ran outside the tenant context it was built in ("The query that ran outside its tenant"). A transaction doesn't stop two owners demoting each other at once ("Write skew"). And a test that passed with the lock removed proved nothing until it was made deterministic. The other notes are smaller stories.

## Refresh-token reuse detection that actually detects reuse

**The textbook version has a hole.** "Rotate the refresh token on every use; if a rotated token is used again, revoke the family" is usually implemented by remembering the previous token. That catches a replay of the token _just_ replaced. A token stolen a day ago (several rotations back) is merely "unknown", so the server shrugs, and the attacker who stole the more recent one is never noticed.

**Fix:** make every refresh token carry which session it belongs to: `<sessionKey>.<secret>`. The key is 128 random bits that appear nowhere else, so presenting it proves you once held a token of that session. With the key, the server can tell "a stale secret of a real session" (a replay, so revoke) from "garbage" (ignore).

**The race that looks like theft.** Two tabs, both with an expired access token, refresh at the same instant with the same token. The first rotates; the second now presents the _previous_ token, which is exactly what theft looks like. Revoking there would sign users out at random. Two layers:

- Server: an atomic `findOneAndUpdate` whose filter includes the current hash, so only one request can win. The loser, if it presents the just-replaced secret within 10 seconds, gets `REFRESH_SUPERSEDED` with **no Set-Cookie** (clearing cookies would sign out the winner, since cookies are shared between tabs).
- Client (dashboard, PR 9): `navigator.locks` serialises refreshes across tabs.

**Verified on Vercel**, which was itself a lesson: the first "replay at once" test was actually 11 seconds late, because each `vercel curl` call spends about 5.5 s starting up, so it correctly revoked. Firing two requests in parallel gave the expected 204 plus `REFRESH_SUPERSEDED`. Read the server's timestamps before believing a timing test.

## Vercel's `[...path]` matched one segment only

M0 deployed `api/[...path].js` and every route worked, because every M0 route was one segment (`/api/health`). The first two-segment route (`/api/auth/login`) got Vercel's own `NOT_FOUND`. Fix: `api/index.js` plus a rewrite of `/api/(.*)`. **Lesson:** a deployment test that only covers the routes you have today says little about the routes you'll add tomorrow; test the routing rule itself (one, two and three segments).

## Logs were collecting location data

A probe for the client-IP question showed production logs storing Vercel's proxy signature and each visitor's city and coordinates. A deny-list of headers (redact `authorization`, `cookie`, ...) can never keep up with headers that proxies add. Switched to an allow-list of seven headers.

## Timing-safe sign-in, measured

"No user enumeration" is easy to claim. Measured on Vercel: wrong password 262–308 ms, unknown email 259–272 ms (a dummy Argon2 hash runs for unknown emails). Without the dummy hash an unknown email would answer in about 20 ms, and the difference would reveal every registered address.

## The cookie through the rewrite

The biggest unknown in the M1 design: does Vercel's rewrite from the dashboard to the API project pass `Set-Cookie` through, with `__Host-` cookies landing on the dashboard's host? API previews sit behind Vercel's login, so this could only be tested in production after merging the first auth PR. It works: both cookies arrive with every attribute intact and are sent back on the next request.

## A measurement that was right about the wrong thing

PR 3 recorded "Argon2 takes about 250 ms on Vercel, right on target, keep the cost". In PR 5, Redis calls on a preview took 200 ms each, which made no sense for two services in the same region. `vercel inspect` showed the preview function running in **`iad1` (Washington)**: CLI previews don't follow the `regions` setting that production follows. The PR 3 numbers had been taken there, and they were mostly a trans-Pacific database round trip.

Re-measured in production (`sin1`): a whole failed sign-in took 64 ms, so Argon2 itself took about 55 ms. The cost was then raised to 64 MiB / 3 passes (about 4.3 times slower), which is what the ADR's own rule asked for. The equal-timing result (no user enumeration) still held, because both paths paid the same round trip.

**Lesson:** a number without its conditions (region, warm or cold, what else ran) isn't a measurement. Check where it ran before believing it. Corrected in ADR 0011 rather than quietly edited, so the reasoning trail stays honest.

## Fail closed, and keep strangers from locking you out

Two design points that are easy to get backwards:

- **If Redis is down, sign-in returns 503.** Failing open would quietly turn off brute-force protection during an outage, which is exactly when an attacker might be causing one.
- **Lockout is keyed on email + IP.** Keyed on email alone, anyone could lock any user out by typing wrong passwords for their address. The per-email limit across IPs slows guessing instead of blocking.

## Same answer, same time: sending email after the response

"Forgot password" must not reveal whether an account exists. Returning the same body is easy, but timing gave it away: an existing account means a token write plus an HTTP call to Resend, an unknown one means nothing. The fix was to answer first and do all of that work afterwards. On Vercel, though, a function can be frozen the moment its response is sent, so work merely "started in the background" may never finish. `waitUntil` from `@vercel/functions` asks the platform to keep the instance alive until a given promise settles. Locally it does nothing and the promise just runs. Measured locally, forgot-password now takes 6.1 ms for a real account and 6.2 ms for an unknown one. The same trick removes a subtler leak in sign-up: notifying the owner of a taken address happens after the response too.

The tokens in those emails sit after `#` in the link, not in the query string. Browsers never send the fragment to a server, so the token stays out of Vercel's request logs and `Referer` headers. The dashboard page reads it with JavaScript and POSTs it.

## The query that ran outside its tenant

The tenant plugin throws on any query that doesn't match the current tenant. Its first test, `withTenant(orgA, () => Model.countDocuments({}))` inside `unscoped`, failed with "no tenant context", even though the call was clearly inside one. The reason is that Mongoose queries are lazy. `Model.find()` builds a query object, and nothing runs until something awaits it. The callback returned the bare query, the context ended, and the caller's `await` ran it afterwards, outside any tenant. `withTenant` now awaits the result inside the context. It's an easy bug to write, and it's exactly the kind of mistake this guard exists to catch.

## Write skew: when a transaction isn't enough

"An organisation always has an owner" sounds like one transaction: count the owners, refuse if this is the last one. But two owners demoting each other at the same moment each count two owners, each demote the other, and both commit. Under MongoDB's snapshot isolation that's allowed, because the two transactions wrote different documents. The fix is to make them write the same one: every membership change first does `$inc: { membershipVersion: 1 }` on the organisation, so MongoDB aborts one with a write conflict and Mongoose retries it, now seeing the other's commit.

Proving it was harder than fixing it. Firing two HTTP requests at once passed every time, **even with the fix removed**: the transactions never actually overlapped. The second attempt at "removing" the fix changed `$inc: 1` to `$inc: 0`, and the test still passed, because a no-op update still claims the document and conflicts. The test that counts holds one transaction open halfway, runs the other against it, then commits. With the write removed it fails ("committed", zero owners); with the write it passes. A test only proves something if it fails when the protection is gone, so check that it does.

## Refreshing a session without tripping over yourself

The API revokes a whole session if an old refresh token is ever presented again (reuse detection). That's good against theft, and a hazard for a dashboard open in three tabs whose access tokens expire at the same moment. Each tab would refresh with the same cookie, and two of them would look like an attacker. The server has a 10-second grace window for this, but the client shouldn't lean on it. In the dashboard:

1. Within one tab, requests that fail together share a single refresh (one in-flight promise).
2. Across tabs, the Web Locks API (`navigator.locks.request('stockroom-auth-refresh', ...)`) lets only one tab refresh at a time.
3. A tab that waited for the lock first checks a "last refreshed at" timestamp in `localStorage`. Cookies are shared by every tab, so if another tab refreshed seconds ago, this tab simply retries its request.

The unit test runs two "tabs" against one lock manager and one storage, and asserts that exactly one refresh request is made.

## The header that didn't notice I'd signed in

After signing in, the pages worked but the header still offered "Sign in" and "Create account" until a reload. Sign-in called `queryClient.clear()` to drop the signed-out cache, then fetched `/api/me` again. `clear()` removes the query objects themselves, while the header's `useQuery` observer stays attached to the removed one. The fresh `/api/me` result went into a new query object that the header never subscribed to; pages mounted after the navigation subscribed to the new one, which is why they looked right.

The fix is to remove every other query but update `['me']` in place with `setQueryData`, in one helper used by sign-in, sign-out and "session ended". Its test subscribes a `QueryObserver` (standing in for the header) before switching users, and fails if the old `clear()` approach comes back. A browser test would have caught this on the first run, which is what PR 10 adds.

## Browser tests on one machine, many visitors

The end-to-end tests sign up six people per run, but the API allows five sign-ups per IP per hour, and every test comes from the same machine. Raising the limit for tests would mean shipping a switch that turns off a security control. Instead, each browser sends its own made-up `X-Forwarded-For` address. The API already trusts that header from the local dev proxy (`TRUST_PROXY=loopback`, the same rule that makes production rate limits see real client IPs), so every test counts as a different visitor and reruns never hit the limit. Nothing changed in the API.

The tests run against their own ports, MongoDB database and Redis database, and every person they create has a unique email address, so nothing needs wiping between runs and a running `pnpm dev` is never touched. Emails are read from Mailpit's HTTP API, polling until the message arrives, because the API sends them after it has answered.

On the first run the invite journey failed for a real reason: after a colleague accepted, the owner's Members tab still showed the old list, served from the 30-second cache. Lists that other people change now ask the server again whenever their tab opens. I also put the header bug from #21 back on purpose, and the sign-in test caught it.

## Numbers at the end of M1

- 13 pull requests (#11 to #23), each with tests and docs.
- 293 tests: API 250, web 35, shared 4, plus 4 Playwright journeys in a real browser. In CI the API tests run against real MongoDB transactions and real Redis.
- 14 ADRs (6 new: sessions and tokens, CSRF, password hashing, tenant isolation, rate limiting, email links).
- Sign-in in production: 248 to 267 ms, the same for a wrong password and an unknown email.
- Bugs caught after merge: 1, the header that didn't update after sign-in (#21). The browser tests now cover it, and found one more before merge (the stale members list, #22).
- Two flaky tests fixed, both the same cause: work that runs after the response (#22).
- New runtime dependencies in M1: 2 (`jose`, `@vercel/functions`). Dev: 1 (`@playwright/test`).

# M1 notes: auth, organisations and roles

Raw notes for a blog post, collected while building. The structure for each problem: symptom, cause, fix, lesson.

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

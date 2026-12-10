# ADR 0009: Sessions: short-lived access token, rotating refresh token, both in httpOnly cookies

- **Status:** Accepted (2026-12-10)
- **Date:** 2026-12-10

## Context

The dashboard is a single-page app on the same origin as the API, thanks to the `/api` rewrite (ADR 0005). We need sign-in that:

- survives page reloads and lasts days, without asking for the password again;
- keeps tokens away from JavaScript, so an XSS bug cannot steal them;
- can be revoked: "sign out other devices", and on password reset;
- detects a stolen refresh token;
- works on serverless functions (ADR 0008), where each request may hit a different instance.

The roadmap committed to short-lived access tokens with rotating refresh tokens and reuse detection.

## Decision

**Two cookies, both set by the API, neither readable by JavaScript:**

| Cookie             | Contents                                                                               | Lifetime                      | Attributes                                       |
| ------------------ | -------------------------------------------------------------------------------------- | ----------------------------- | ------------------------------------------------ |
| `__Host-access`    | JWT signed with HS256: `sub` (user ID), `sid` (session ID), `iat`, `exp`, `iss`, `aud` | 10 minutes                    | `HttpOnly; Secure; SameSite=Lax; Path=/`         |
| `__Secure-refresh` | 32 random bytes, base64url, opaque                                                     | 30 days absolute, 7 days idle | `HttpOnly; Secure; SameSite=Lax; Path=/api/auth` |

- **The `__Host-` prefix** makes the browser refuse the cookie unless it is `Secure`, has `Path=/` and has no `Domain`. So the cookie is locked to the exact host the browser sees, and no other subdomain can set or overwrite it. The refresh cookie uses `__Secure-` because `__Host-` requires `Path=/`, and we want the refresh token sent **only** to `/api/auth/*`, not with every request.
- **Access token:** verified with no database read (signature and expiry checks only), which is the point of having one. It carries **no roles**. Roles are read from `memberships` on every organisation request, so a role change or removal applies immediately rather than in up to 10 minutes. Signed with `jose`. The secret comes from `ACCESS_TOKEN_SECRET`; a second, optional previous secret allows rotating it without signing everyone out.
- **Refresh token:** opaque and random. Only its SHA-256 hash is stored, in the user's `sessions` document. Each successful refresh **rotates** it: a new token is issued and the old one becomes `previousTokenHash`.
- **Reuse detection:** if a refresh presents a token that matches some session's `previousTokenHash` (not its current one), two parties hold the same token, so one of them stole it. The whole session is revoked (`revokedReason: 'refresh-token-reuse'`), both cookies are cleared, and an audit event is written. The legitimate user signs in again; the attacker's copy is now useless too.
- **The two-tab race.** Two tabs can both see an expired access token and refresh at the same moment with the same token. The first wins and rotates; the second now presents the previous token, which looks exactly like theft. Two layers:
  1. **Client:** the dashboard serialises refreshes across tabs with `navigator.locks.request('stockroom-refresh', ...)`. Cookies are shared across tabs, so a tab waiting for the lock wakes up with the new cookie and simply retries its request.
  2. **Server grace window:** a previous token presented **within 10 seconds of its rotation** gets a 401 `REFRESH_SUPERSEDED` and does **not** revoke the session. The client retries with the cookie the browser now has. After 10 seconds, reuse is treated as theft. The window is short enough that a stolen token is almost never replayed inside it, and long enough to cover slow networks.
- **Rotation is atomic:** `findOneAndUpdate({ tokenHash: hash(presented), revokedAt: null, expiresAt: { $gt: now } }, { $set: { tokenHash: hash(next), previousTokenHash: hash(presented), rotatedAt: now, lastUsedAt: now } })`. Two concurrent refreshes cannot both succeed, because MongoDB updates a single document atomically.
- **Revocation:** sign-out revokes the current session. "Sign out other devices" revokes every session of the user except the current `sid`. A password reset revokes all of them. Revoked sessions stop refreshing immediately. Their access tokens keep working for **at most 10 minutes**, which we accept (see Consequences).
- **Login** always creates a new session (new ID, new token), so a session ID set before login cannot be reused (no session fixation).

## Alternatives considered

- **One opaque session cookie, looked up on every request** (classic server sessions). Simpler and instantly revocable, and OWASP's default for first-party web apps. It costs one database or Redis read per request, though, and the roadmap asked for the access/refresh design, which is also the design most commonly discussed in interviews. Revisit if the 10-minute revocation lag becomes a problem.
- **Access token in JavaScript memory with an `Authorization` header.** Immune to CSRF, but readable by any XSS, and lost on every reload, which forces a refresh call at startup anyway. With same-origin cookies we get both protections: `httpOnly` against XSS theft, plus ADR 0010 against CSRF.
- **Tokens in `localStorage`.** Readable by any script on the page. Rejected.
- **JWT as the refresh token.** Gains nothing: a refresh is a database operation anyway (rotation, reuse check), and an opaque random value can't be decoded or forged.
- **Writing JWT signing ourselves** with `node:crypto` HMAC. It is a few lines, but mistakes such as algorithm confusion, non-constant-time comparison or missing claim checks are classic vulnerabilities. `jose` is small, has no dependencies and is widely audited.

## Consequences

- New dependency `jose`, requested in the M1 design note.
- A revoked session's access token stays valid for up to 10 minutes. For the most sensitive actions (change password, delete organisation, transfer ownership) the API also checks that the session is still active in the database.
- Setting cookies through the dashboard's rewrite must be verified on a preview deploy before more is built on it (design note, Risks).
- Locally the API is reached at `http://localhost:5173` through the Vite proxy. Browsers treat `localhost` as a secure context, so `Secure` cookies work there without HTTPS. Tests set and read cookies explicitly.

## Amendment (2026-12-10): refresh tokens carry a session key

As first written, reuse detection compared the presented token with the session's `previousTokenHash` only. That catches a replay of the token **immediately** before the current one, but a stolen token that is two or more rotations old would simply be "unknown", and the theft would go unnoticed.

The refresh token is now `<sessionKey>.<secret>`:

- `sessionKey`: 128 random bits, fixed for the session's life, stored as is (unique index). It appears nowhere else: not in the access token, not in any API response. Knowing it means having held one of the session's tokens.
- `secret`: 256 random bits, replaced on every refresh. Only its SHA-256 is stored (`tokenHash`, and `previousTokenHash` for the grace window).

A refresh looks the session up by key. If the secret is the current one, the session rotates atomically. If it is the previous one within 10 seconds, the answer is `REFRESH_SUPERSEDED`. **Any other secret with a valid key is a replay of an old token, however old, and revokes the session.** Sign-out requires a current or just-replaced secret, so a key alone cannot sign anyone out.

Other details settled in the implementation:

- **Idle timeout:** 7 days without a refresh ends a session, in addition to the 30-day maximum. A refresh does not extend the 30 days; the refresh cookie's `Max-Age` counts down to that end.
- `POST /api/auth/refresh` answers 204 with new cookies. `REFRESH_SUPERSEDED` deliberately sends **no** `Set-Cookie`, because clearing cookies there would sign out the tab that won the race.
- Routes that manage sessions also check in the database that the caller's session is still active, so a device signed out from elsewhere cannot use its remaining access-token minutes to do so.

Verified on a Vercel preview: two refreshes fired at the same moment with the same token gave one 204 and one `REFRESH_SUPERSEDED`, and the session stayed active. A replay 11 seconds after rotation revoked the session, and the legitimate device's next refresh got 401.

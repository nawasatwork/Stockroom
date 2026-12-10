# M1 design note: Auth, organisations and roles

- **Status:** Accepted (2026-12-10); in progress
- **Date:** 2026-12-10
- **Related ADRs:** [0009 sessions and tokens](../adr/0009-sessions-and-tokens.md), [0010 CSRF](../adr/0010-csrf-protection.md), [0011 password hashing](../adr/0011-password-hashing.md), [0012 tenant isolation](../adr/0012-tenant-isolation.md), [0013 rate limiting](../adr/0013-rate-limiting.md)

## Goal

People can create an account, sign in, create a shop (organisation), invite teammates with a role, and work inside that shop. No shop can ever see or change another's data. M1 is done when:

1. Register, verify email, sign in, sign out, reset password, and "sign out other devices" work in the deployed app.
2. A stolen refresh token used twice kills its whole session (reuse detection), and this is tested.
3. Tests prove that org A cannot read or change org B's data through any endpoint.
4. Login is rate-limited per IP and per account, using the real client IP.
5. Every security-relevant event is written to an audit log.
6. Playwright covers the main flows end to end.

## Out of scope

- Social login (OAuth), SSO, passkeys. Possible later; the session design does not prevent them.
- TOTP two-factor is a stretch goal. If it does not fit, it moves to M5.
- Billing per organisation (M3 is about shop payments, not Stockroom subscriptions).

## What we found before designing (verified 2026-12-10)

- **Node 26 has Argon2 built in** (`crypto.argon2`). It hashed with OWASP's minimum parameters locally with no warning. No password-hashing dependency is needed (ADR 0011).
- **The client IP through the dashboard rewrite is real and cannot be spoofed.** Probes sent through `stockroom-henna.vercel.app` and directly to the API both reached the function with `X-Forwarded-For` set to the caller's real IP. A forged `X-Forwarded-For: 6.6.6.6` was replaced by Vercel in both cases. Rate limiting can trust that header in production (ADR 0013).
- **The function runs in `sin1`** (Singapore) as configured. The `bom1` in logs is the Mumbai edge where requests enter Vercel.
- **Our request logs record too much.** The same probes showed logs carrying Vercel's `x-vercel-proxy-signature`, the `forwarded` header (which includes a signature), and the caller's city and coordinates. Fixed in this milestone: logs keep an allow-list of headers instead of a deny-list (see Logging below).
- **Mailpit has an HTTP send API** (`POST /api/v1/send`), so a fetch-based mailer can serve both Mailpit locally and Resend in production without an email library.
- **Upstash free:** 500,000 commands per month. Rate limiting runs only on auth endpoints, about two commands per limited request (ADR 0013).
- **Not yet verified:** that Vercel's rewrite passes the API's `Set-Cookie` through to the browser. This is checked on a preview deploy in the first auth PR, before anything else is built on cookies.

## Data model

All in MongoDB. IDs are ObjectIds. Emails are stored lowercased and trimmed.

| Collection      | Fields (main ones)                                                                                                                                                       | Indexes                                                               |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| `users`         | `email`, `passwordHash` (PHC string), `name`, `emailVerifiedAt`, `createdAt`                                                                                             | unique `email`                                                        |
| `sessions`      | `userId`, `tokenHash` (current refresh token), `previousTokenHash`, `rotatedAt`, `createdAt`, `lastUsedAt`, `expiresAt`, `revokedAt`, `revokedReason`, `userAgent`, `ip` | unique `tokenHash`; `previousTokenHash`; `userId`; TTL on `expiresAt` |
| `organisations` | `name`, `slug`, `createdAt`                                                                                                                                              | unique `slug`                                                         |
| `memberships`   | `orgId`, `userId`, `role` (`owner`/`admin`/`staff`), `createdAt`                                                                                                         | unique `(orgId, userId)`; `userId`                                    |
| `invites`       | `orgId`, `email`, `role`, `tokenHash`, `invitedBy`, `expiresAt`, `acceptedAt`                                                                                            | unique `tokenHash`; `(orgId, email)`; TTL on `expiresAt`              |
| `emailTokens`   | `userId`, `purpose` (`verify-email`/`reset-password`), `tokenHash`, `expiresAt`, `usedAt`                                                                                | unique `tokenHash`; TTL on `expiresAt`                                |
| `auditEvents`   | `orgId?`, `actorUserId?`, `action`, `targetType?`, `targetId?`, `ip`, `userAgent`, `requestId`, `at`, `meta`                                                             | `(orgId, at)`; `(actorUserId, at)`                                    |

A **session** is one signed-in device. It is the "token family" of ADR 0009: each refresh rotates the token inside the same session document.

**Every token that is sent to a user** (refresh, email verification, password reset, invite) is 32 random bytes, sent once, and stored only as a SHA-256 hash. A database leak does not reveal usable tokens. SHA-256 is enough here, and a slow hash is not needed, because the tokens are random and long, unlike passwords.

## API

All under `/api`. Bodies are JSON validated by zod schemas in `packages/shared`. Errors are Problem Details with new codes added to `docs/problems.md`.

| Method and path                         | Auth                 | Purpose                                                           |
| --------------------------------------- | -------------------- | ----------------------------------------------------------------- |
| `POST /auth/register`                   | none                 | create user, send verification email                              |
| `POST /auth/verify-email`               | none                 | consume verification token                                        |
| `POST /auth/login`                      | none                 | password check, create session, set cookies                       |
| `POST /auth/refresh`                    | refresh cookie       | rotate refresh token, new access token                            |
| `POST /auth/logout`                     | refresh cookie       | revoke this session, clear cookies                                |
| `POST /auth/resend-verification`        | access               | new verification link for a signed-in, unverified user (ADR 0014) |
| `POST /auth/forgot-password`            | none                 | send reset email (same response whether or not the email exists)  |
| `POST /auth/reset-password`             | none                 | consume reset token, set password, revoke all sessions            |
| `GET /me`                               | access               | current user and their memberships                                |
| `GET /me/sessions`                      | access               | list of signed-in devices                                         |
| `DELETE /me/sessions/:id`               | access               | sign out one device                                               |
| `POST /me/sessions/revoke-others`       | access               | sign out every other device                                       |
| `POST /orgs`                            | access               | create an organisation; creator becomes `owner`                   |
| `GET /orgs/:orgId`                      | member               | organisation details                                              |
| `GET /orgs/:orgId/members`              | member               | list members                                                      |
| `PATCH /orgs/:orgId/members/:userId`    | owner/admin          | change role                                                       |
| `DELETE /orgs/:orgId/members/:userId`   | owner/admin, or self | remove member or leave                                            |
| `POST /orgs/:orgId/invites`             | owner/admin          | invite by email                                                   |
| `GET /orgs/:orgId/audit`                | owner/admin          | audit log for the organisation                                    |
| `POST /invites/accept`                  | access               | accept an invite (signed-in user's email must match)              |
| `GET /orgs/:orgId/invites`              | owner/admin          | pending invites (added in PR 8)                                   |
| `DELETE /orgs/:orgId/invites/:inviteId` | owner/admin          | revoke a pending invite (added in PR 8)                           |

**The organisation is chosen by the URL** (`/orgs/:orgId/...`), never by a header or by "current org" state on the server. A request can only act in one organisation, and the URL says which. A middleware loads the caller's membership for that org. With no membership the request gets **404, not 403**, so outsiders cannot even confirm the organisation exists.

### Roles

| Action                                                 | owner | admin | staff |
| ------------------------------------------------------ | ----- | ----- | ----- |
| Use the shop's features (catalogue, orders: M2+)       | yes   | yes   | yes   |
| Invite, remove staff, change staff role                | yes   | yes   | no    |
| Manage admins, delete organisation, transfer ownership | yes   | no    | no    |
| Read audit log                                         | yes   | yes   | no    |

An organisation always has at least one owner. The last owner cannot leave or be demoted, and this rule is enforced in a transaction.

**Clarified while building PR 7 (2026-12-10):**

- **Changing roles is owner-only.** "Change staff role" in the table above had no meaning for an admin: the only other role an admin could give is admin, which is "managing admins", an owner right. Owners can give any role, including `owner` (co-owners). Ownership is transferred by making someone else owner, then stepping down.
- **Removing members:** owners can remove anyone; admins can remove staff; anyone can leave. The last owner can do neither (409 `LAST_OWNER`).
- **Insufficient role inside an org you belong to** is 403 `FORBIDDEN`. 404 is only for outsiders, who must not learn the org exists.
- **Creating an organisation requires a verified email** (ADR 0014): 403 `EMAIL_NOT_VERIFIED`.
- **Why the "last owner" check needs more than a transaction.** Two owners demoting each other at the same moment: each transaction counts the owners, sees the other one still there, and commits. Result: no owner. This is _write skew_, and MongoDB's snapshot isolation does not prevent it, because the two transactions write different documents. The fix: every transaction that changes memberships first writes to the organisation document (`$inc: { membershipVersion: 1 }`). Now the two transactions do write the same document; MongoDB aborts one with a write conflict, Mongoose retries it, and the retry sees the first one's result.
- **No tenant-scoped model exists yet.** `organisations` and `memberships` are global by design (ADR 0012), and `auditEvents` holds both account events (no org) and org events, so it is read through the audit service with an explicit `orgId` instead. The `tenantScoped` plugin and its reusable test suite are built and tested in this PR against a test model; `invites` (PR 8) is its first real user, then everything in M2.

## Cross-cutting changes

- **Logging:** request logs keep an **allow-list** of headers (`user-agent`, `content-type`, `content-length`, `accept`, `x-request-id`, `origin`, `sec-fetch-site`). Everything else is dropped, which closes the leak found above. Client IP is logged once, as `ip`. The `Set-Cookie` and `Cookie` redaction stays as a second layer.
- **Client IP:** `TRUST_PROXY` config. On Vercel the first `X-Forwarded-For` address is trusted, because Vercel overwrites it. Locally only the Vite proxy on loopback is trusted.
- **Security headers:** the dashboard's `vercel.json` sets a Content-Security-Policy (only our own scripts), `frame-ancestors 'none'`, `Referrer-Policy: strict-origin-when-cross-origin`, `X-Content-Type-Options: nosniff` and `Permissions-Policy`. HSTS is already added by Vercel on `*.vercel.app`. The API sets `nosniff` and `frame-ancestors 'none'` too. This is a handful of lines with no library needed.
- **New config:** `APP_ORIGIN` (dashboard URL, used for CSRF and email links), `ACCESS_TOKEN_SECRET` (at least 32 random bytes), `TRUST_PROXY`, `MAIL_TRANSPORT` (`mailpit` or `resend`), `MAIL_FROM`, `RESEND_API_KEY` (production only). All are validated at startup like the existing variables.
- **Audit log** written from the service layer, never from routes, for these events: register, login success and failure, logout, refresh-token reuse, password reset, email verified, session revoked, org created, member invited, joined, role changed, removed.

### Invites (decided while building PR 8, 2026-12-10)

- **Who invites whom:** owners invite admins or staff; admins invite staff only (managing admins is an owner right). Nobody is invited straight in as owner: ownership is given by promotion, after joining. Admins can revoke only staff invites.
- **The link:** `https://<dashboard>/accept-invite#token=...`, a 256-bit single-use token stored as SHA-256, in the fragment like every emailed token (ADR 0014). It lasts **7 days**. Inviting the same email again replaces the earlier invite, so only the newest link works. The email is sent after the response, with the same per-recipient cap as account emails.
- **Accepting:** signed in, with an active session, and with a **verified email that equals the invited one**. Otherwise anyone who saw the link could join, or a typo'd address could be claimed by its owner without proving it. A different address gets 403 `FORBIDDEN`; an unknown, expired, used or revoked link gets `TOKEN_INVALID`; an existing member gets 409 `ALREADY_MEMBER`. Someone without an account signs up with the invited address, verifies it, then accepts.
- **Acceptance is atomic:** one transaction locks the org (the membership version, as in PR 7), marks the invite used and creates the membership.
- **Finding an invite by its token is the first deliberate cross-tenant read.** The token is all we have, so the lookup runs in `unscoped('accept invite: find by token')` (logged), and everything after it runs in `withTenant(invite.orgId)`. That is the escape hatch ADR 0012 designed, used for exactly what it is for.
- **`invites` is the first real tenant-scoped model,** and it runs the reusable isolation suite. Its `tokenHash` index is the one index not led by `orgId`, because the token lookup has no org.
- **Audit:** `member.invited` (meta: email, role), `invite.revoked`, `member.joined`. Org admins already know the invited address, so storing it in their org's log adds nothing they didn't type themselves.
- **The email's subject never contains user input** (org names are user input); the org and inviter names appear only in the body, HTML-escaped.

## Dashboard

- Pages: sign up, sign in, verify email, forgot and reset password, accept invite, create org, org home, members and invites, sessions, audit log.
- **The dashboard never sees a token.** Both cookies are `httpOnly`. On a 401 with code `UNAUTHENTICATED`, the API client calls `/auth/refresh` once and replays the request. Concurrent refreshes across tabs are serialised with the Web Locks API (`navigator.locks`); see ADR 0009 for why.
- The route tree under `/orgs/:orgId` mirrors the API, so a URL can be shared and bookmarked.

## New dependencies (approval needed)

| Package                                                      | Why                                                                                                                 | Alternatives                                                                                                        |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `jose` (API), approved 2026-12-10                            | Sign and verify the short-lived access token (JWT, HS256). Standards-compliant, no dependencies, widely audited.    | Writing JWT handling by hand: easy to get subtly wrong (algorithm confusion, timing-safe comparison, claim checks). |
| `@vercel/functions` (API), approved 2026-12-10               | `waitUntil`: keeps the function alive until account emails, sent after the response, are done (ADR 0014).           | Awaiting the send in the request, which leaks through timing whether an account exists.                             |
| `@playwright/test` (`e2e` package, dev), approved 2026-12-10 | End-to-end tests, already part of the stack. Its own workspace package, so `pnpm test` stays fast and browser-free. | none                                                                                                                |

Nothing else: password hashing uses `node:crypto`, email uses `fetch`, rate limiting is a short Lua script, security headers are set by hand.

## Production email (decided 2026-12-10)

Resend without a verified domain can only deliver to the account owner's own address, and we have no custom domain. Options considered:

1. **Resend, owner-only delivery (chosen).** Production verification and reset emails reach only your inbox. Locally everything goes to Mailpit, and the e2e tests use Mailpit. The live demo shows a clear "emails are only delivered to the demo owner" note, and demo accounts are pre-verified by a seed script.
2. **Gmail SMTP with an app password.** Free and delivers anywhere, but needs an SMTP library, sends from a personal address, and has a daily cap.
3. Buy a domain later and verify it with Resend. Nothing in the code changes; only config does.

## Delivery plan (one PR each)

1. This design note, ADRs, changelog.
2. Platform: header allow-list logging, `TRUST_PROXY`, security headers, CSRF middleware, new config.
3. Users and passwords; register, login and logout with cookies, **verified on a Vercel preview**.
4. Refresh rotation, reuse detection, the session list and "sign out other devices".
5. Rate limiting, lockout and the audit log.
6. Mailer, email verification and password reset.
7. Organisations, memberships, roles, the tenant plugin, and cross-tenant tests.
8. Invites.
9. Dashboard: auth pages, organisation pages, sessions.
10. Playwright e2e in CI.
11. Deploy, docs, blog notes. Stretch: TOTP.

### Decided at the end of M1 (2026-12-10)

- **Demo accounts are private.** The seed script exists as promised above, but its logins are not published: the session list shows each session's IP, and any user can sign out all other devices, so a shared login would expose visitors to each other. A public read-only demo stays in M5.
- **TOTP is deferred** to the "Later" list in the roadmap, to keep M1 small and to build it when it can be tried with a real authenticator app.

## Risks

| Risk                                                  | Mitigation                                                                                                           |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Rewrite strips `Set-Cookie`                           | verified on a preview in PR 3, before anything builds on cookies; fallback is a dashboard-side Vercel Function proxy |
| Concurrent refresh in two tabs looks like token theft | server grace window plus Web Locks on the client (ADR 0009)                                                          |
| Argon2 cost too high on a cold serverless instance    | measure p95 login time on Vercel and tune parameters within OWASP's equivalent settings                              |
| Upstash command budget                                | rate limits only on auth endpoints; measured in M1's deploy notes                                                    |
| A query forgets the tenant filter                     | the plugin throws on any tenant-scoped query without `orgId`, and tests cover every model (ADR 0012)                 |

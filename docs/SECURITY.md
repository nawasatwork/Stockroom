# Security

What Stockroom protects, against whom, and how. This is a living threat model: each milestone adds its own section before the feature ships. Report a vulnerability through a [private GitHub security advisory](https://github.com/nawasatwork/Stockroom/security/advisories/new), not a public issue.

**Current state:** M0 to M4 are in production, and every control below is in place unless it says "planned". M5 completes the model for the public API, the demo and the launch ([design note](design/m5-public-api-launch.md)).

## Assets

| Asset                         | Where                        | Why it matters                               |
| ----------------------------- | ---------------------------- | -------------------------------------------- |
| Database credentials          | Vercel environment variables | full read/write access to all tenants' data  |
| Redis URL (includes password) | Vercel environment variables | rate-limit state, later job and session data |
| Tenant data (M1+)             | MongoDB Atlas                | one shop must never see another's            |
| Payment events (M3)           | Stripe webhooks              | forged events could mark orders paid         |

## Threat model

Who might attack, what they want, what stops them, and what is left. The details are in the sections below.

| Attacker                                 | Wants to                                | What stops them                                                                    | What is left                                                                             |
| ---------------------------------------- | --------------------------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Anyone on the internet                   | guess passwords                         | slow hashing, limits per address, a block after 5 wrong tries                      | a weak password reused from another site; there is no second factor yet                  |
| Anyone on the internet                   | find out who has an account             | the same answer and the same timing either way                                     | nothing known                                                                            |
| Anyone on the internet                   | hold stock without paying               | limits per address and per email, holds that run out                               | many addresses at once could empty a small shop for 40 minutes                           |
| Anyone on the internet                   | use up the free allowances              | limits everywhere, cheap refusals                                                  | a large flood still takes the demo offline; Vercel pauses the project, and no bill comes |
| The owner of another shop                | read or change this shop's data         | the shop's id in every query, enforced below the code that asks; 404 for outsiders | a mistake in that one guard, which has a test suite of its own                           |
| A member of the shop                     | do more than their role allows          | the role is checked on the server for every route (tested for all of them)         | an owner can do everything, on purpose                                                   |
| A removed member                         | keep access                             | the membership is read on every request                                            | a stream that is already open, for up to 2 minutes, with ids only                        |
| A website the user visits                | act with the user's cookies             | requests from other sites are refused                                              | nothing known                                                                            |
| Someone with a script on our page        | steal the session                       | a strict content policy, cookies no script can read                                | it could act as the user while the page is open                                          |
| Someone with a leaked API key            | read or change the shop                 | permissions, expiry, revoking at once, no refunds                                  | everything the key allows, until someone notices                                         |
| A visitor in the public demo             | change or ruin the demo, spy on others  | one read-only rule before every dashboard route, masked customers, no device list  | what they type at the demo shop's checkout is kept until the night, as initials only     |
| Someone who sends false payment messages | get goods without paying                | signatures, and asking the provider what really happened                           | nothing known                                                                            |
| A shop with a webhook                    | make our server call internal addresses | only public addresses, checked at the moment of connecting                         | nothing known                                                                            |
| Someone who copies the database          | use the passwords and keys in it        | hashes, and encryption with a key that is not in it                                | names, emails and orders are readable                                                    |
| The author of a package we use           | run code on our server                  | locked versions, no install scripts, a day's wait, a weekly audit                  | a malicious release nobody has noticed for a day                                         |

**What we don't defend against:** someone who controls the owner's computer, Vercel, MongoDB Atlas or GitHub account.

## Controls in place

### Secrets

- Secrets never enter the repo. `.env` and `.env.*` are git-ignored (except `.env.example`, which holds only local Docker values). Production secrets exist only in the Vercel environment settings of the `stockroom-api` project.
- The dashboard project has **no** environment variables. Anything given to a Vite build ends up in public JavaScript.
- Config validation reports _which_ variables are invalid, never their values.
- The MongoDB URI is never logged. Connection logs show only the host and database name.

### Logging

- **Request headers are logged from an allow-list** (`user-agent`, `content-type`, `content-length`, `accept`, `origin`, `sec-fetch-site`, `x-request-id`). Everything else is dropped. This replaced a deny-list on 2026-12-10, after production logs were found to carry Vercel's proxy signature and the caller's city and coordinates. Response headers are not logged at all (only the status code), so `Set-Cookie` cannot leak.
- Redaction of `Authorization`, `Cookie`, `Set-Cookie` and `X-API-Key` stays as a second layer.
- The client IP is logged once, as `ip`, resolved by the trusted-proxy rule below.
- Query strings are never logged and never echoed back in error responses (`instance` uses the path only), because tokens are sometimes passed in URLs. A regression test covers this.
- An incoming `X-Request-Id` is accepted only if it matches `^[A-Za-z0-9_-]{1,64}$`, so clients cannot inject content into logs through it.

### Errors

- Unknown errors become a generic 500 Problem Details response. Stack traces, messages and library details stay in the server log, where the response's `requestId` finds them.
- Malformed JSON and oversized bodies (over 100 kB) are rejected with 400 and 413 before reaching any route.

### HTTP

- `X-Powered-By` is disabled. Every API response carries `Cache-Control: no-store` (shared caches never store it), `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'` and `Referrer-Policy: no-referrer`.
- The dashboard is served with a strict CSP (only its own scripts, styles and connections; no inline code, which the Vite build does not need), `frame-ancestors 'none'`, `nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, a restrictive `Permissions-Policy` and `Cross-Origin-Opener-Policy: same-origin`. HSTS with preload is added by Vercel.
- **CSRF** ([ADR 0010](adr/0010-csrf-protection.md)): `POST`, `PUT`, `PATCH` and `DELETE` are rejected with 403 unless `Sec-Fetch-Site` is `same-origin`, or, when a browser sends no Fetch Metadata, `Origin` equals `APP_ORIGIN`. Clients without either header are only allowed when they carry no sign-in cookies. Bodies must be JSON (415 otherwise), so HTML forms on other sites can never submit to the API. Checked on a Vercel preview.
- **Client IP:** on Vercel the first `X-Forwarded-For` address is trusted, because Vercel overwrites that header (a forged value was replaced, checked 2026-12-10). Locally only the Vite proxy on loopback is trusted. Rate limits and audit logs rely on this.
- No CORS headers are ever sent: the browser reaches the API same-origin through the rewrite.
- HTTPS everywhere in production (Vercel). Connections to Atlas and Upstash are TLS (`mongodb+srv://` and `rediss://`).
- Source files are not served: on the API project only `public/` is static and `/src/*` and `/dist/*` return 404, which was checked on the production deploy.

### Every route, checked by a test

[every-route.test.ts](../apps/api/test/every-route.test.ts) asks the router which routes exist, so none can be forgotten:

- **Each has a written rule:** public, signed in, member, admin, owner, API key or scheduler. A route without one fails the test. Strangers get 401, outsiders 404, members without the role 403.
- **Each gets bad input:** database operators (`{"$ne": null}`), lists and huge numbers where text belongs, zero bytes, `__proto__`, and broken ids. None may answer with a 5xx.
- **Why operators can't reach the database:** every body and query is read through a zod schema that expects text to be text, and Mongoose drops fields the model doesn't have (`strictQuery`).

### Error reports (M5)

Unexpected errors go to Sentry, a company outside this project ([ADR 0031](adr/0031-error-monitoring.md)). It's off until `SENTRY_DSN` is set.

- **Sent:** the error's type, its message without data, the files and lines it passed through, the route's pattern, the request id, the status, the type and id of a background job, the version and the environment.
- **Never sent:** addresses, queries, headers, cookies, bodies, IP addresses, users, and the server's name. The SDK collects most of these unless told otherwise, so we build a new event from the list above instead of removing things from its own.
- **Messages are cleaned:** everything in double quotes, emails, web and database addresses, IP addresses, and long strings with digits (keys, tokens, ids). A name written into a message without quotes would get through, so our own messages don't contain any.
- **Tested on the bytes that leave,** in the API and in a real browser, with an error full of secrets.
- **The browser connects to Sentry itself,** so Sentry sees the visitor's IP address for the connection. Storing it is turned off in the project's settings (DEPLOYMENT.md).

### Supply chain

- Dependencies are locked (`pnpm-lock.yaml`, `--frozen-lockfile` in CI and on Vercel).
- pnpm refuses dependency install scripts unless they are explicitly allowed (`allowBuilds`), and refuses versions published less than a day ago (a common window for malicious releases).
- GitHub Actions are pinned to full commit SHAs, and the workflow token is read-only.
- New dependencies are added only with a stated reason.
- **Known vulnerabilities are looked up** on every pull request and every Monday ([audit.yml](../.github/workflows/audit.yml)); anything from "moderate" up makes the check red. Then: update the package; if a package in between asks for the old version, set an override in `pnpm-workspace.yaml` with the advisory's number, and run the tests.

### Accounts and sessions (M1)

- Passwords: Argon2id via `node:crypto`, cost 64 MiB / 3 passes (raised from OWASP's minimum after measuring about 55 ms in production; target about 250 ms), salted, stored as PHC strings, compared in constant time, NFC-normalised, 12–128 characters, no composition rules ([ADR 0011](adr/0011-password-hashing.md)).
- **No user enumeration.** Sign-up answers 202 `check-email` whether or not the email is taken. Sign-in gives one identical 401 for an unknown email and a wrong password, and runs a dummy hash for unknown emails so the timing matches (measured on Vercel: the same time either way).
- Sessions ([ADR 0009](adr/0009-sessions-and-tokens.md)): a 10-minute HS256 access token (`jose`, algorithm pinned, issuer and audience checked) in a `__Host-` cookie, and a random 256-bit refresh token in a `__Secure-` cookie scoped to `/api/auth`. Both are `HttpOnly; Secure; SameSite=Lax`. Only a SHA-256 hash of the refresh token is stored. Every sign-in creates a new session (no fixation), and sign-out revokes it server-side.
- **Refresh rotation with reuse detection:** every refresh replaces the token. Refresh tokens are `<sessionKey>.<secret>`, so a replay of _any_ earlier token of a session (not just the last one) is recognised and revokes the whole session. Two tabs refreshing at once are not mistaken for theft: a 10-second grace window answers the loser with `REFRESH_SUPERSEDED`, and the dashboard serialises refreshes with Web Locks. Sessions end after 7 idle days or 30 days at most.
- Users can list their sessions and sign out one device or all others. These routes re-check the caller's session in the database, so the up-to-10-minute validity of a revoked session's access token cannot be used against them.
- The access-token secret is different for Production and Preview, marked Sensitive in Vercel, and can be rotated without signing anyone out (DEPLOYMENT.md).
- **Email verification and password reset** ([ADR 0014](adr/0014-email-verification-and-password-reset.md)): links carry a 256-bit single-use token, stored only as SHA-256, in the URL fragment (never sent to a server, so never in request logs or `Referer`). Verification links last 24 hours, reset links 30 minutes; only the latest of each works. Sign-up and forgot-password do the account-dependent work (lookup, token, sending) after the response, so the answer and its timing are the same for any email (measured locally: 6.1 ms known, 6.2 ms unknown). A password reset revokes every session and sends a "password changed" notice. The user's name is HTML-escaped in emails.
- Users leave the API only through an explicit field list (`toUserDto`); the password hash can never be serialised by accident.
- **Demo accounts** (DEPLOYMENT.md): three verified accounts on reserved `.example` addresses that can never receive mail. Their password comes from an environment variable on the owner's machine, is stored only as an Argon2id hash, and is never committed or printed. The logins are not published: a shared login would expose every visitor's IP in the session list. Re-running the seed resets the demo and signs everyone out.

### The public demo (M5, [ADR 0030](adr/0030-public-demo.md))

Anonymous people reach signed-in routes here, so the controls are deliberately few and central:

- **One way in:** `POST /api/auth/demo`, limited to 10 an hour per address, opens a session for the shared visitor account, an admin of Demo Shop. Its password is 32 random bytes, hashed and never kept, so it can't be signed in to any other way. The session lasts one hour at most and is marked as a demo in the database and in the access token.
- **Read-only by one rule:** a middleware in front of every route the dashboard's cookies reach refuses every method but `GET`, `HEAD` and `OPTIONS` with `403 DEMO_READ_ONLY`, before any route runs. It allows only the session's own refresh and sign-out, and the routes for signed-out people (sign up, sign in, reset), which never act as the visitor. A new route is closed to the demo without anyone remembering it: the route test walks every route as a visitor. A forged or expired token is left to the route's own check, which answers 401.
- **Nothing about other visitors:** no IP address or browser is stored for a demo session, nothing goes in the audit log, and the Devices list is refused (every visitor shares one account, so it would list them all).
- **Customers are masked:** names become initials and emails disappear, in the list and on each order, and search goes by order number only, so a visitor can't test whether an email has ordered. Anyone can type a real person's details at the demo shop's checkout; no later visitor reads them.
- **No live stream** for visitors (ADR 0025's streams cost compute every hour); the 30-second refresh instead.
- **Put back every night:** the shop's products, orders, stock, events, payments, API keys and webhooks are deleted through the tenant guard and refilled. A test lists every collection with an `orgId`, so a new one is either emptied or kept on purpose.

### Organisations and tenant isolation (M1)

- **Shop settings** (name, currency, opening the public shop) change only through an owner-only endpoint, and every real change is in the audit log with its old and new value.
- **One central guard** ([ADR 0012](adr/0012-tenant-isolation.md)): every query on tenant-owned data must filter by exactly the `orgId` of the current tenant context, or the `tenantScoped` plugin throws. No context, another tenant's id, `$in`/`$ne` tricks, and updates that move a document between tenants all throw. A reusable test suite runs these checks against every tenant-scoped model, and a lint rule forbids raw driver access that would bypass the plugin.
- **The URL chooses the org** (`/orgs/:orgId/...`); the caller's membership is checked on every request. Non-members get the same 404 as for an org that doesn't exist. A test calls every org endpoint as an owner of another org and asserts 404 and no change.
- **Roles are checked on the server** for every action: changing roles is owner-only; admins can remove staff only; anyone can leave. Role changes, removals and reads of the audit log re-check the session in the database.
- **An org always has an owner.** Membership changes run in a transaction that first writes the org document, so two owners demoting each other at once cannot both succeed (write skew). A deterministic test holds one transaction open and proves the other is refused, and that it would commit without the write.
- Creating an organisation requires a verified email.
- **Invites** carry a 256-bit single-use token (SHA-256 stored, in the URL fragment, 7 days; re-inviting replaces the old link). Only the invited address can accept, and only once it is verified; anyone else holding the link gets 403 without learning the address. Owners invite admins or staff, admins only staff, nobody straight in as owner. The org name, which is user input, never appears in the email subject and is HTML-escaped in the body. A test proves the address check by removing it and watching the test fail.

### Dashboard (M1)

- **No token is ever readable by JavaScript:** both auth cookies are `httpOnly`, and the dashboard never stores a token. An XSS bug could still make requests while the page is open, but it could not steal a session to use elsewhere. The strict CSP (no inline scripts) makes such a bug harder to exploit.
- **Emailed-link tokens** are read from the URL fragment and immediately removed from the address bar and browser history. Verifying is a button press, not automatic on load, so mail scanners that open links can't use a token up.
- **No open redirects:** the `next` parameter after sign-in only accepts a path on this site (`/…`), never `//host`, `\\host` or a full URL.
- **Signing out**, or a session ending, drops every cached response, so the next person at a shared computer sees nothing of the previous user's data.
- The role-based buttons shown are a convenience only; every rule is enforced by the API.

### Brute force and abuse (M1)

- Per-IP limits ([ADR 0013](adr/0013-rate-limiting.md)): sign-in 20 per 10 minutes, sign-up, forgot-password and verification resend 5 per hour each, refresh 60 per minute. At most 5 account emails per address per hour, enforced silently (no email bombing, nothing to probe). IPv6 clients are counted per `/64`. 429 responses carry `Retry-After`.
- **Lockout per email and IP:** 5 wrong passwords within 15 minutes block that email from that IP for 15 minutes, before the password is even checked. Keyed on the pair, so a stranger cannot lock a real user out. Across all IPs, 50 failures per hour slow every further attempt for that email by 1 second instead of blocking it.
- **Fail closed:** if Redis is unreachable, sign-in answers 503 rather than allowing unlimited guessing.
- Emails never appear in Redis keys or the audit log in clear text, only a truncated SHA-256.

### Product images (M2)

Uploads go straight from the browser to storage, never through the API ([ADR 0018](adr/0018-object-storage.md)).

- **Only owners and admins** get an upload URL, for one of their own shop's products. The URL is valid for 5 minutes and has the **type and size signed in**: storage refuses a file of any other type or size (tested against RustFS).
- **Allowed types:** JPEG, PNG and WebP only, at most 2 MB. **No SVG**, which can carry scripts.
- **Checked before use:** a file becomes a product image only after the API has checked the stored object's size and type and **read its first bytes** (the magic number). An HTML page renamed to `.png` is refused and deleted.
- **Private bucket:** nobody can list it or read a file without a signed URL from the API. Keys are random (128 bits) under `orgs/<orgId>/products/<productId>/`.
- **Served from the storage domain**, never from the dashboard's origin, so even a file that slipped through can't run script there. The dashboard's CSP names the storage host in `img-src` and `connect-src`.
- **Limits:** 8 images per product (counting unfinished uploads) and 50 MB per shop, so one shop can't use up the free storage.
- **Nothing is forgotten in the bucket:** every object is either a product image or recorded as due for deletion (an unfinished upload, a refused file, a removed image), and a sweep deletes the due ones.
- **The API's B2 key** is limited to the one bucket. A broader key, needed once to set CORS, is temporary and deleted afterwards (DEPLOYMENT.md).

### Public shop (M2)

Anyone can browse an open shop and place orders without an account, so the shop's routes (`/api/shop/:slug/...`) have their own rules.

- **Only what a customer needs:** active products, prices, image URLs, and availability as "in stock", "only N left" (5 or fewer) or "sold out". No SKUs, exact stock levels, drafts or internal statuses. A closed shop and an unknown address answer the same 404.
- **Holding stock without paying** is the main abuse. Limits: 10 checkouts per IP per 10 minutes, 120 shop requests per IP per minute, at most 10 units per line and 20 lines, at most 3 orders awaiting payment per email per shop (a soft limit: two checkouts at the same instant can both pass it), and each order's hold runs out after 40 minutes (the 30-minute payment window plus a margin, ADR 0021).
- **The customer's order link** carries a 256-bit token in the URL fragment, which browsers never send to a server. The API stores only its SHA-256. The page sends the token in a POST body, not the path, because paths are logged. The order page shows the email masked (`g•••@example.com`) and nothing about staff.
- **CSRF:** the shop's pages call the API from the dashboard's origin. A request from elsewhere carries no sign-in cookies and is allowed by the CSRF rule (ADR 0010); the rate limits are its guard, and these routes act on no account.
- **Customer emails** are personal data: shown to the shop's members, never written to logs or the audit log (a test checks both).

### Scheduled maintenance (M2)

- `GET /api/cron/maintenance` runs only with `Authorization: Bearer <CRON_SECRET>`, which Vercel sends to its scheduled runs. The comparison is constant-time (both sides hashed first, so lengths don't leak either). Without a configured secret the route answers 404; any other caller gets 401.
- `CRON_SECRET` is at least 32 characters, Production only, marked Sensitive, and never in the repository or chat (DEPLOYMENT.md has a way to set it without it appearing on screen).
- The route only does work that is already due (expired holds, objects past their delete time), and every step is safe to repeat, so a replayed or duplicate run can't do harm.

### Background jobs (M4)

- **The job consumer has no public URL.** It is a separate function that only Vercel Queues can call (checked: a direct request to its path reaches the normal API, which answers 404). A message holds only a job id.
- **Jobs hold no readable secrets and no addresses:** only ids. Links in emails are made when the email is sent and stored as hashes (tested). Errors kept on a job don't quote the recipient. The one exception is below.
- **A customer's order link** can't be made again, because their browser already has it. It travels in the job **encrypted** and is erased when the job finishes, also when it fails for good. It is never in the event, the order or the logs (tested).
- **Encryption of stored secrets** ([ADR 0026](adr/0026-imports-and-stored-secrets.md), [secret-box.ts](../apps/api/src/lib/secret-box.ts)): AES-256-GCM with a random nonce per value. The shop and the field are authenticated with it, so a value copied to another shop doesn't open, and neither does a changed or shortened one (tested). The key, `DATA_ENCRYPTION_KEY`, lives only in the environment; a leaked database alone reveals nothing. A key id in each value allows rotation.
- **Events hold no customer details:** no name, no email address, no order link, because events will leave the system as webhooks (tested).
- **Order emails can't be used to harass or to block someone.** Anyone can type another person's address into a checkout, so these emails don't repeat the name from the form, and one address gets at most 10 an hour. That count is separate from account emails: flooding an address can't stop its owner's password reset (tested).
- **A shop's job runs in that shop's tenant context** (ADR 0012), so a handler's queries are checked like a request's.

### Live updates (M4)

- **The stream is an ordinary request** (`GET /api/orgs/:orgId/stream`, [ADR 0025](adr/0025-live-updates.md)): the same cookies, membership check and tenant context as every other route. Non-members get the same 404 as everywhere, and another shop's events never appear (tested).
- **It says which order changed, never the order.** The dashboard loads that through the normal API, which decides what the member may see (tested: no name, no amount).
- **Access ends within 2 minutes.** A stream lasts 110 seconds, and each new one checks the membership and, unlike other reads, that the session is still active. Until then a removed member could still learn the ids of orders, not their contents.
- **At most 3 streams per user;** a fourth ends the oldest. A colleague can't end someone else's (tested).

### Outgoing webhooks (M4)

A shop chooses an address, and our server calls it. Without care that lets anyone use our server to reach what only it can reach (server-side request forgery, SSRF). The rules are in [ADR 0024](adr/0024-outgoing-webhooks.md).

- **Only public addresses** ([public-address.ts](../apps/api/src/lib/public-address.ts)): private, loopback, link-local (cloud metadata), carrier-grade, multicast and reserved ranges are refused, for IPv4, IPv6 and IPv4 inside IPv6. If a name has several addresses, all must be public.
- **Checked when connecting,** inside the socket's own DNS lookup, so a name that changes its meaning after the check gains nothing (tested with a name that is public first and private at connection). Every attempt opens a new connection: a reused one would skip the check.
- **Only `https://` on port 443,** no username or password in the address, no redirects, 10 seconds in all, and at most 1 kB of the answer is read. That text is shown to the shop as plain text.
- **`WEBHOOKS_ALLOW_PRIVATE` lifts these rules for local development.** The API refuses to start with it when `NODE_ENV=production` (tested).
- **Secrets:** 32 random bytes per endpoint, encrypted with the shop and field bound in, in an answer only when created or replaced, never logged (tested).
- **The address may hold a key of the receiver's,** so logs and the audit log show only its host.
- **Only owners and admins** manage endpoints and read the log; another shop's endpoints and deliveries are "not found" (tested). Creating, changing, deleting, replacing a secret and turning off are audited.
- **Our server as a nuisance:** 5 endpoints per shop, a limit on calls that make us send something or look up a name (60 an hour per IP), and an endpoint that keeps failing is turned off.
- **Messages hold no customer details,** like the events they come from.

### Catalogue import (M4)

- **Owners and admins only,** like every change to the catalogue. Another shop's import is "not found" (tested).
- **The file goes straight to the private bucket** with a presigned URL for exactly its size, and is deleted about two hours later. It is never served to a browser.
- **Limits:** 5 MB, 5,000 rows, one open import per shop, 30 an hour per IP. A file of only line breaks is refused before it fills the memory (tested).
- **Nothing changes without a confirmation,** and the confirmation is audited with the numbers of changes.
- **Downloads can't run formulas.** A cell that starts with `=`, `+`, `-` or `@` gets an apostrophe in front, so a SKU from someone else's file can't become code in Excel (tested).

### Public API and its keys (M5)

A key is a password that lives in someone else's configuration. The rules are in [ADR 0027](adr/0027-api-keys.md) and [ADR 0028](adr/0028-public-api-rate-limits.md).

- **Shown once, stored as SHA-256.** A key has about 190 random bits, so the fast hash is safe. It never reaches the logs or the audit log, which name it by its first 8 characters (tested).
- **Only what it was given:** the routes are one list in which each names its permission, and a test tries every route with a key that lacks it. No route reaches members, settings, webhooks, the audit log or other keys.
- **The key decides the shop.** Finding it is the one read outside a shop's context; everything after runs in that shop's tenant context, and another shop's data is "not found" (tested).
- **Keys and cookies never stand in for each other** (tested). `/api/v1` reads only the `Authorization` header, the dashboard's routes only cookies. A key in the address is ignored, because addresses end up in logs.
- **One answer for missing, wrong, expired and revoked keys** (tested). Revoking works from the next request on.
- **Answers are cut down to a published shape,** so an internal field can't slip out. Orders leave out the history, which names staff, and payment details.
- **`orders:read` includes customers' names and emails,** and the page says so where it is chosen.
- **Repeated requests count once.** Orders and stock changes need an `Idempotency-Key`, stored in the same transaction as the change (tested with 20 at once). The record holds the first answer, which for an order includes the customer's name and email. It belongs to the shop and is deleted after 24 hours.
- **A leaked key can't send money back:** there are no refunds through the API. Everything a key changes is in the histories and the audit log under its name.
- **Unknown fields in a body are refused,** so a key can't set something the documentation doesn't name.
- **Limits:** 60 requests in any 60 seconds and 5,000 a day per shop, 30 made-up keys per IP in 10 minutes, 10 keys per shop. A refused shop or address is remembered in memory, so refusing costs almost nothing.

### Payments (M3)

- **Stripe webhooks are verified on the raw body** (`POST /api/payments/stripe/webhook`, ADR 0020): the JSON parser skips that path, `express.raw` takes at most 256 kB of `application/json`, and the SDK's `constructEvent` checks the `Stripe-Signature` HMAC with the endpoint secret and a 5-minute tolerance, so a captured delivery can't be replayed later. A missing, wrong or stale signature, or a body that was somehow parsed already, is `400 SIGNATURE_INVALID`, logged without the body, before any order is touched (tested with forged, tampered and stale signatures). The route exists only when `PAYMENTS_PROVIDER=stripe`.
- **Stripe keys are test keys only:** a live key (`sk_live_…`, `rk_live_…`) is refused at start-up, and payments report `misconfigured`. The keys live in Vercel's settings and the git-ignored `apps/api/.env.stripe.local`, never in the repository.
- **A payment event is never trusted for state.** Processing fetches the session it names from the provider and decides from that (ADR 0020). An event can at worst make us look at a session; it can't mark an order paid that the provider doesn't show as paid.
- **Once only:** each event's id is recorded in the same transaction as the order change, under a unique index. Replays and concurrent duplicates change nothing (tests deliver one event six times at once).
- **Tenant isolation:** the shop comes from the session's metadata, which we set when creating it, and every lookup runs in that shop's tenant context. A session from another shop named with this shop's id is "not found" (tested).
- **Money only goes back through the provider,** with idempotency keys, so nothing is refunded twice: `late-refund:<session>` for a late payment (a repeated or racing event refunds once), `refund:<order>:<attempt>` for a staff refund. Staff refunds are for owners and admins only, one at a time (a conditional update claims the refund before the provider is called; tested with three clicks at once), audited, and counted as refunded only when the provider confirms. Staff can't mark an online order paid by hand.
- **The demo payment page** (`/api/shop/:slug/payments/simulated/:sessionId`) is public like the rest of the shop: the session id (128 random bits) is its key, and button presses are limited to 30 per IP per 10 minutes. No real money moves; the shop reports `payments: { provider: 'simulated' }` so its pages can say so.
- **The order's private token never goes to the payment provider.** Payment pages return to `/shop/:slug/order/return`, which carries no secret; the browser that checked out kept the token in `localStorage` for a day and reopens the order with it. The return path is followed only within the app.
- **No card data** ever reaches Stockroom: with Stripe, customers type card details on Stripe's own page; the simulated page asks for none.

### Audit log (M1)

- Security events are written to `auditEvents` with actor, IP, user agent and request ID: sign-up, email verified, password reset requested and done, sign-in success, failure and lockout, sign-out, refresh-token reuse, session revoked, other sessions revoked. Kept for one year (TTL index).
- Writing an event never fails the user's request (the action has already happened); a failed write is logged at error level.

## Accepted risks

### Atlas network access is open to all IPs (`0.0.0.0/0`)

**Why:** Vercel Functions have no fixed outbound IP address on the free plan, so an IP allowlist is impossible without a paid feature.

**Impact:** anyone on the internet can attempt to connect to the cluster. They still need valid credentials.

**Mitigations:**

- The database user `stockroom-api` has only `readWrite` on the `stockroom` database, on this one cluster. It is not an admin and cannot read other databases or change users.
- The password is long, random and generated by Atlas.
- TLS is required by Atlas.
- The credential lives only in Vercel; rotating it means changing it in Atlas and in the Vercel variable, then redeploying.

**Revisit:** if the project moves to a host with a static egress IP, or to Atlas private networking.

### No backups on Atlas M0

The free tier has no backups. Acceptable while it holds only demo data, and listed in [DEPLOYMENT.md](DEPLOYMENT.md).

## Planned (designed in each milestone's ADRs before the code)

Nothing is left: the last planned control, the public demo's, is in place since PR 6 of M5 (above).

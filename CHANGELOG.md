# Changelog

What changed in each milestone, newest first. One line per change, linking the pull request. The reasons live in the [ADRs](docs/adr/) and the [design notes](docs/design/); the hardest problems are in the [build notes](docs/blog/).

Format based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## M5: Public API, hardening and launch

### Added

- M5 design note and ADRs 0027 (API keys), 0028 (public API rate limits), 0029 (public API), 0030 (public demo) and 0031 (error monitoring); the ADR index is complete again ([#47](https://github.com/nawasatwork/Stockroom/pull/47))
- API keys: up to 10 per shop, shown once and stored as a hash, with chosen permissions (`products:read`, `orders:read`), an expiry date and "last used"; made and revoked by owners and admins on a new dashboard page, and audited; new codes `API_KEY_LIMIT`, `INSUFFICIENT_SCOPE` ([#48](https://github.com/nawasatwork/Stockroom/pull/48))
- The reading half of the public API under `/api/v1`: shop, products, variants by SKU, orders; a [guide](docs/API.md) ([#48](https://github.com/nawasatwork/Stockroom/pull/48))
- Limits for the public API per shop: 60 requests in any 60 seconds (exactly, also across the edge of a minute) and 5,000 a day, with `X-RateLimit-*` and `Retry-After` headers; counted in MongoDB, so API traffic can't use up the Redis commands sign-in needs ([#48](https://github.com/nawasatwork/Stockroom/pull/48))

- Writing through the public API: create and change products, add and remove stock, place orders and mark them paid, fulfilled or cancelled, with the new permissions `products:write` and `orders:write`. Orders and stock changes need an `Idempotency-Key`, so a repeated request happens once; histories name the API key that did something; new codes `IDEMPOTENCY_KEY_REQUIRED`, `IDEMPOTENCY_KEY_REUSED` ([#49](https://github.com/nawasatwork/Stockroom/pull/49))
- API documentation made from the code: an OpenAPI 3.1 document at `/api/v1/openapi.json` and a page at `/developers`; a test fails if a route and its description differ ([#49](https://github.com/nawasatwork/Stockroom/pull/49))

- Error reports to Sentry from the API and the browser, off until `SENTRY_DSN` and `VITE_SENTRY_DSN` are set and reported under `features.errorReports`. Each event is rebuilt from an allow-list: no addresses, names, emails, cookies, IP addresses or request contents ([#50](https://github.com/nawasatwork/Stockroom/pull/50))
- A dependency audit on every pull request and every Monday ([#50](https://github.com/nawasatwork/Stockroom/pull/50))
- A test that takes the list of routes from the router, checks who may call each, and sends each one bad input; a route without a written rule fails it ([#50](https://github.com/nawasatwork/Stockroom/pull/50))
- The threat model in [SECURITY.md](docs/SECURITY.md): who might attack, what stops them and what is left ([#50](https://github.com/nawasatwork/Stockroom/pull/50))

- The dashboard's new look: design tokens in Tailwind's `@theme` (brand green, page grey, corners, shadow) and shared components that use them; a side menu that wraps on a phone; orders grouped by day, with the status filter as one-click chips ([#51](https://github.com/nawasatwork/Stockroom/pull/51))
- A browser test that runs axe (WCAG 2.1 A and AA) on every main dashboard page and fails if one scrolls sideways at phone width; it keeps a picture of each page at both widths ([#51](https://github.com/nawasatwork/Stockroom/pull/51))

- The public demo: "Look around the demo" on the front page opens Demo Shop for an hour without an account, read-only by one rule in front of every dashboard route (new code `DEMO_READ_ONLY`). Visitors see customers as initials, get no Devices page and no live stream, and leave nothing in the audit log; they can still buy from the demo shop and watch the order arrive [#52](https://github.com/nawasatwork/Stockroom/pull/52)
- Demo Shop has sample products and a week of sample orders in every status, put back every night by the scheduled maintenance [#52](https://github.com/nawasatwork/Stockroom/pull/52)
- A front page for visitors that says what Stockroom does [#52](https://github.com/nawasatwork/Stockroom/pull/52)
- The public shop in the "Market" look: green header and band, round pictures (a quiet tint with a letter when there is none), pill buttons and fields; the accessibility test now covers the shop and the demo too [#52](https://github.com/nawasatwork/Stockroom/pull/52)

- A load test with k6 on a development machine: browsing the shop and finding its limit, 100 buyers for 5 items (never oversold), and the public API at its limit; results and the improvement in [load/README.md](load/README.md) [#53](https://github.com/nawasatwork/Stockroom/pull/53)

- The README explains the project in two minutes, with pictures and a diagram; M5 build notes; a tab icon and a description for search results ([#54](https://github.com/nawasatwork/Stockroom/pull/54))

### Security

- Six published vulnerabilities in dependencies of dependencies removed (`mongodb-memory-server` 12, newer `minimatch` and `zod` below `@vercel/queue`) ([#50](https://github.com/nawasatwork/Stockroom/pull/50))

### Changed

- Product lists (shop, dashboard, `/api/v1/products`) read plain data instead of Mongoose documents: about 16% more lists a second under load, measured before and after; products saved before newer fields existed still list with those fields' defaults [#53](https://github.com/nawasatwork/Stockroom/pull/53)
- The demo seed also deletes the old shop's products and orders; before, they were left behind [#52](https://github.com/nawasatwork/Stockroom/pull/52)
- "Add to cart" buttons are named "Add to cart: Mug", starting with the words they show, so voice control finds them (WCAG 2.5.3) [#52](https://github.com/nawasatwork/Stockroom/pull/52)
- Secondary text is darker, links inside sentences are underlined, and every table scrolls inside its own panel on a phone: what the accessibility test found ([#51](https://github.com/nawasatwork/Stockroom/pull/51))
- With "reduce motion" set in the system, the dashboard shows no fades or pulsing ([#51](https://github.com/nawasatwork/Stockroom/pull/51))
- A webhook that a shop's own server refuses, or an email its recipient's side refuses, is logged as a warning: errors are now only what we can fix ([#50](https://github.com/nawasatwork/Stockroom/pull/50))
- ADR 0013's numbers corrected: Upstash counts the commands inside a script too, so the free plan covers roughly 40,000 sign-ins a month, not 100,000 ([#48](https://github.com/nawasatwork/Stockroom/pull/48))

## M4: Background jobs and real-time (2026-12-16)

### Added

- M4 design note and ADRs 0022 (background jobs), 0023 (transactional outbox), 0024 (outgoing webhooks), 0025 (live updates) and 0026 (imports and stored secrets) ([#40](https://github.com/nawasatwork/Stockroom/pull/40))
- Background jobs: stored in MongoDB and woken by Vercel Queues (a polling loop locally), claimed by one worker at a time with a lease, retried with backoff and jitter, kept as `dead` with their error when they fail for good; the maintenance run rings again for lost ones (`overdueJobs`) ([#41](https://github.com/nawasatwork/Stockroom/pull/41))
- Order events (`order.created`, `paid`, `fulfilled`, `cancelled`, `refunded`), written in the same transaction as the order change and kept for 30 days; an `event.dispatch` job turns each into its follow-up jobs, each created once ([#42](https://github.com/nawasatwork/Stockroom/pull/42))
- Emails to customers: order received (with their private order link), paid, refunded and cancelled; at most 10 per address per hour, counted apart from account emails ([#42](https://github.com/nawasatwork/Stockroom/pull/42))
- Encryption for secrets that must be read back (AES-256-GCM, bound to the shop and field, with key rotation): `DATA_ENCRYPTION_KEY`, optional, reported under `features.encryption` ([#42](https://github.com/nawasatwork/Stockroom/pull/42))
- Outgoing webhooks: up to 5 endpoints per shop for order events, signed as in Standard Webhooks, with a secret shown once and replaceable with a day's overlap; 8 attempts over about 28 hours, a delivery log, failed deliveries with "Send again", and endpoints that turn off after 3 failures in a row or a `410`; only public HTTPS addresses, checked when connecting; a [receiver's guide](docs/WEBHOOKS.md); new codes `WEBHOOK_LIMIT`, `WEBHOOK_DISABLED`, `DELIVERY_PENDING` ([#43](https://github.com/nawasatwork/Stockroom/pull/43))
- Catalogue import from CSV files (up to 5,000 rows): a check that shows every change and every mistake before anything happens, then background jobs that apply each row exactly once and continue after a crash; rows matched by SKU, so the same file twice changes nothing; stock changes in the ledger as "Import"; a template and a problem report to download; new codes `IMPORT_IN_PROGRESS`, `IMPORT_NOT_READY` ([#44](https://github.com/nawasatwork/Stockroom/pull/44))
- Live updates: the orders list and the order page show new orders and status changes within about 2 seconds, over Server-Sent Events. One stream per browser, shared by its tabs; none while the tab is hidden or unused for 10 minutes; the page asks every 30 seconds when there is no stream. `LIVE_UPDATES=off` turns it off, reported under `features.liveUpdates` ([#45](https://github.com/nawasatwork/Stockroom/pull/45))

### Changed

- Account emails and invites are background jobs: six attempts over about two hours instead of one, with the link made when the email is sent ([#41](https://github.com/nawasatwork/Stockroom/pull/41))
- Importing from an FTP server is no longer planned; CSV files cover the need (ADR 0026) ([#44](https://github.com/nawasatwork/Stockroom/pull/44))
- The cost of live updates measured in production: about 2 GB-hours per hour watched, a third of the free allowance at 2 hours a day (ADR 0025); M4 build notes ([#46](https://github.com/nawasatwork/Stockroom/pull/46))

### Fixed

- Signing in right after the page opened, while the server was slow to answer, could sign you out again at once: the refusal of the page's own session refresh deleted the new cookies. Signing in and refreshing now take turns ([#46](https://github.com/nawasatwork/Stockroom/pull/46))

## M3: Payments (2026-12-15)

Live with the demo payment provider; Stripe in test mode runs locally.

### Added

- M3 design note and ADRs 0019 (payment providers: Stripe in test mode, and a simulated provider for the live demo), 0020 (webhook processing) and 0021 (payment timing, late payments and refunds) ([#35](https://github.com/nawasatwork/Stockroom/pull/35))
- Payment core: a provider interface and the simulated provider (`PAYMENTS_PROVIDER=simulated`, reported under `features.payments`); checkout opens a 30-minute payment page after reserving the stock; events processed exactly once, from the session's current state, in any order; a payment for an already cancelled order refunded automatically; cancelling an order closes its payment page first; new codes `AMOUNT_BELOW_MINIMUM`, `PAYMENT_PROVIDER_ERROR`, `PAYMENT_IN_PROGRESS`, `PAYMENT_WINDOW_CLOSED` ([#36](https://github.com/nawasatwork/Stockroom/pull/36))
- Stripe Checkout in test mode (`PAYMENTS_PROVIDER=stripe`, test keys only): sessions in the shop's currency only, keyed so a retry never opens a second page; a webhook verified on the raw body (`400 SIGNATURE_INVALID` otherwise); delayed payments counted only once the money arrives; one contract test suite run against both providers; `pnpm dev:stripe` and `pnpm stripe:smoke` for a local sandbox, and a real test-card payment checked end to end ([#37](https://github.com/nawasatwork/Stockroom/pull/37))
- Refunds of orders paid online from the dashboard (owners and admins): sent to the provider one at a time and never twice, refunded only when the provider confirms (in its answer, a refund event, or the scheduled run's re-check after 15 minutes), failures shown with a retry; new code `REFUND_IN_PROGRESS` ([#38](https://github.com/nawasatwork/Stockroom/pull/38))
- Paying in the shop: "Place order and pay", the demo payment page (Pay, Decline, Cancel), a return page that reopens the order without its token going to the provider, payment states on the customer's and the staff's order pages; Playwright pays, declines, cancels and refunds ([#38](https://github.com/nawasatwork/Stockroom/pull/38))
- Demo payments are on in production (`PAYMENTS_PROVIDER=simulated`); Stripe's webhook signature checked on a Vercel preview, with the raw body arriving unchanged; M3 build notes ([#39](https://github.com/nawasatwork/Stockroom/pull/39))

### Fixed

- Production builds of the dashboard failed on a restored build cache (`ERR_PNPM_UNEXPECTED_VIRTUAL_STORE`), leaving an older version live: its project now skips the cache, as the API's already did ([#39](https://github.com/nawasatwork/Stockroom/pull/39))

### Changed

- Checkout orders hold their stock for 40 minutes instead of 30: the payment window plus a margin for a late confirmation (ADR 0021) ([#36](https://github.com/nawasatwork/Stockroom/pull/36))

## M2: Catalogue, inventory and orders (2026-12-13)

Live at https://stockroom-henna.vercel.app, with each shop's public page at `/shop/<slug>`.

### Added

- Scheduled maintenance: a Vercel Schedule every 15 minutes calls `/api/cron/maintenance` (authenticated with `CRON_SECRET`), which releases expired holds in every shop and deletes stored objects that are due. `CRON_SECRET` is optional: missing or invalid, only the schedule is off, and `/api/ready` reports `schedule` under `features`. ([#34](https://github.com/nawasatwork/Stockroom/pull/34))

- Public shop: an open shop gets a page at `/shop/:slug` where anyone can browse active products (availability as "in stock", "only N left" or "sold out"), keep a cart and check out without an account. The order holds its stock for 30 minutes and has a private link (a 256-bit token in the fragment, stored hashed) where the customer follows its status. Abuse limits: checkouts and requests per IP, 10 per line, 3 unpaid orders per email per shop (new code `PENDING_ORDER_LIMIT`). The settings page shows the shop's public link. ([#33](https://github.com/nawasatwork/Stockroom/pull/33))
- Staff orders: API routes to list (newest first, paged by order number, status filter, search by number or email), read, place and change orders; dashboard Orders tab with the list, an order page with its lines, history and only the status buttons the member's role allows, and a "New order" form with a product picker and per-line stock errors. Order events in the audit log. ([#31](https://github.com/nawasatwork/Stockroom/pull/31))
- Orders core (ADR 0016, ADR 0017): placing an order reserves every line's stock in one transaction, all or nothing, with `OUT_OF_STOCK` naming each short line; per-shop order numbers from 1001; price and name snapshots; the five-state machine with its transition table in `@stockroom/shared`, role rules and conditional status updates; stock and ledger moves for paid, cancelled, expired and refunded; expired holds released on demand and by a backstop across shops; audit events. Race tests: 50 checkouts for the last unit (one wins), overlapping multi-line orders, and concurrent status changes. New codes `OUT_OF_STOCK` and `INVALID_TRANSITION`. ([#30](https://github.com/nawasatwork/Stockroom/pull/30))
- Product images (ADR 0018): RustFS in Docker Compose and CI, an S3 client on `aws4fetch`, presigned uploads straight from the browser with the type and size signed in, a magic-number check before a file becomes an image, signed read URLs that stay the same all day, removal and reordering, 8 images per product and 50 MB per shop, a sweep for abandoned and removed files, and a bucket set-up script for CORS. Dashboard: images on the product page and the main image in the list. New codes `IMAGE_LIMIT` and `UPLOAD_INVALID`. ([#28](https://github.com/nawasatwork/Stockroom/pull/28))
- Dashboard catalogue: a Products tab (where a shop now opens) with search, status and stock filters and sort kept in the URL, and "Load more" paging; a new-product page; a product page to edit details, add, edit and archive variants, adjust stock with a reason and read each variant's stock history. Staff see the catalogue and adjust stock; owners and admins edit it. Catalogue events in the audit log. ([#27](https://github.com/nawasatwork/Stockroom/pull/27))
- Products and variants API: create with a first variant and opening stock, edit, add and archive variants; SKUs unique per shop ignoring case; cursor pagination (newest or by name), word-prefix and SKU search, status and stock filters; stock adjustments by any member with an append-only ledger that never lets stock drop below zero or below reserved units; audit events for catalogue edits; a shop's currency locks once it has products. ([#26](https://github.com/nawasatwork/Stockroom/pull/26))
- Money helpers in `@stockroom/shared` (supported currencies with their ISO 4217 exponents, strict parsing, exact formatting); a currency per shop chosen at creation; an owner-only Settings tab (name, currency, shop open) with an `org.updated` audit event. ([#25](https://github.com/nawasatwork/Stockroom/pull/25))
- "This organisation doesn't exist" now links back to your organisations. ([#25](https://github.com/nawasatwork/Stockroom/pull/25))
- M2 design note and ADRs 0015–0018: money as integer minor units, inventory reservations without overselling, the order state machine, object storage (RustFS locally, Backblaze B2 in production). ([#24](https://github.com/nawasatwork/Stockroom/pull/24))

### Changed

- Dashboard pages load on demand (one chunk per route): the first download went from 553 kB to 472 kB, and a shop visitor never downloads the dashboard's pages. ([#34](https://github.com/nawasatwork/Stockroom/pull/34))
- A wrong or missing image-storage setting (`S3_*`) no longer stops the API: uploads turn off, the error is logged with the variable names, and `/api/ready` and the status page show `images: misconfigured`. Environment values are trimmed and an empty value counts as not set. Production builds skip Vercel's build cache. Fixes an outage where one mistyped `S3_REGION` failed every request. ([#32](https://github.com/nawasatwork/Stockroom/pull/32))
- "← Products" and "← Orders" links go up one level of the address, not of the route tree, which sent "← Orders" to the products. ([#31](https://github.com/nawasatwork/Stockroom/pull/31))
- End-to-end tests send their made-up client address only to the API, not to every site the browser talks to: on image storage, the extra header failed the cross-origin upload's CORS check. ([#28](https://github.com/nawasatwork/Stockroom/pull/28))
- The dashboard's CSP allows the production image bucket (`s3.eu-central-003.backblazeb2.com`) for images and uploads. An `S3_ENDPOINT` without `https://`, as B2's web UI shows it, now gets an error that says so, at start-up and in the set-up script. ([#29](https://github.com/nawasatwork/Stockroom/pull/29))

## M1: Auth, organisations and roles (2026-12-10)

Live at https://stockroom-henna.vercel.app. TOTP two-factor sign-in, the stretch goal, was deferred (see the roadmap).

### Added

- M1 design note and ADRs 0009–0013: sessions and tokens, CSRF, password hashing, tenant isolation, rate limiting. Changelog started. ([#11](https://github.com/nawasatwork/Stockroom/pull/11))
- CSRF protection (Fetch Metadata, Origin fallback), JSON-only request bodies, security headers on the API and the dashboard, trusted client IP, `APP_ORIGIN` config. ([#12](https://github.com/nawasatwork/Stockroom/pull/12))
- Sign-up, sign-in, sign-out and `GET /api/me`: Argon2id passwords, `jose` access tokens, sessions with hashed refresh tokens, `httpOnly` cookies, no user enumeration. ([#13](https://github.com/nawasatwork/Stockroom/pull/13))
- Refresh-token rotation with reuse detection (session key in each token, 10-second two-tab grace window), 7-day idle timeout, session list, sign out one device or all others. ([#14](https://github.com/nawasatwork/Stockroom/pull/14))
- Login rate limiting (per IP, IPv6 /64) and lockout per email + IP, failing closed without Redis; audit log of account and session events. ([#15](https://github.com/nawasatwork/Stockroom/pull/15))
- Demo shop seed script: verified owner, admin and staff accounts, a pending invite and audit history, built through the real services; rerunning it resets the demo. Production checked end to end. ([#23](https://github.com/nawasatwork/Stockroom/pull/23))
- Playwright end-to-end tests in CI (`e2e` package): sign-up, email verification through Mailpit, sign-in and sign-out, password reset, the full invite journey with two browsers, and an outsider kept out of an organisation. ([#22](https://github.com/nawasatwork/Stockroom/pull/22))
- Dashboard pages: sign-up, sign-in, email verification, forgot and reset password, accept invite, organisations (members, roles, invites, audit log) and signed-in devices. The API client refreshes expired sessions once, serialised across tabs with Web Locks. ([#20](https://github.com/nawasatwork/Stockroom/pull/20))
- Invites by email: owners invite admins or staff, admins invite staff; only the invited, verified address can accept; list and revoke pending invites. `invites` is the first real tenant-scoped model. ([#19](https://github.com/nawasatwork/Stockroom/pull/19))
- Organisations, memberships and roles (owner, admin, staff), the `tenantScoped` plugin with its reusable test suite, the org audit log, cross-tenant tests, and a race-proof "last owner" rule. ([#18](https://github.com/nawasatwork/Stockroom/pull/18))
- Email verification, password reset and "someone tried to sign up" notices (ADR 0014): Mailpit locally, Resend in production, sent after the response with `waitUntil`; single-use hashed tokens in the URL fragment; reset signs out every device. ([#16](https://github.com/nawasatwork/Stockroom/pull/16))

### Changed

- The members, invites and audit pages check the server every time their tab opens, so a colleague who just joined shows up without waiting for the 30-second cache. Found by the new end-to-end tests. ([#22](https://github.com/nawasatwork/Stockroom/pull/22))
- Request logs keep an allow-list of headers instead of a deny-list, and no response headers. ([#12](https://github.com/nawasatwork/Stockroom/pull/12))

- Argon2 cost raised to 64 MiB / 3 passes after production measured about 55 ms at OWASP's minimum. ([#15](https://github.com/nawasatwork/Stockroom/pull/15))

### Fixed

- Two audit tests could read or clear the log before the background sign-up task had written to it, and failed now and then in CI. ([#22](https://github.com/nawasatwork/Stockroom/pull/22))
- The dashboard header kept showing "Sign in" after signing in (and the user's name after signing out) until the page was reloaded. ([#21](https://github.com/nawasatwork/Stockroom/pull/21))
- CI could fail on a cold cache when test files downloaded the MongoDB binary in parallel; it is now downloaded once before the tests start. ([#17](https://github.com/nawasatwork/Stockroom/pull/17))
- Vercel only routed one-segment `/api/*` paths to the function; now one function plus a rewrite handles every path. ([#13](https://github.com/nawasatwork/Stockroom/pull/13))

### Security

- Production logs were storing Vercel's proxy signature and visitors' city and coordinates; fixed by the allow-list. ([#12](https://github.com/nawasatwork/Stockroom/pull/12))

## M0: Foundation (2026-12-10)

Live at https://stockroom-henna.vercel.app.

### Added

- Repository, pnpm workspace, TypeScript 6 strict config, ESLint and Prettier, MIT licence. Design note and ADRs 0001–0006. ([#1](https://github.com/nawasatwork/Stockroom/pull/1), [#2](https://github.com/nawasatwork/Stockroom/pull/2))
- Docker Compose: MongoDB replica set, Redis, Mailpit with health checks. ([#3](https://github.com/nawasatwork/Stockroom/pull/3))
- API: validated config, pino logging with request IDs and redaction, Problem Details errors, health and readiness, graceful shutdown. ([#4](https://github.com/nawasatwork/Stockroom/pull/4))
- `packages/shared` schemas; dashboard skeleton (React, Vite, Router, TanStack Query, Tailwind) showing API status. ([#5](https://github.com/nawasatwork/Stockroom/pull/5))
- Tests against real MongoDB transactions and Redis; GitHub Actions CI. ([#4](https://github.com/nawasatwork/Stockroom/pull/4), [#5](https://github.com/nawasatwork/Stockroom/pull/5))
- Deployment: API as a Vercel Function in Singapore, dashboard on Vercel with an `/api` rewrite, MongoDB Atlas, Upstash Redis. ([#6](https://github.com/nawasatwork/Stockroom/pull/6), [#7](https://github.com/nawasatwork/Stockroom/pull/7))
- ARCHITECTURE, SECURITY, DEPLOYMENT docs and M0 build notes. ([#10](https://github.com/nawasatwork/Stockroom/pull/10))

### Fixed

- API crashed on Vercel (`ERR_MODULE_NOT_FOUND`): the serverless entry is now bundled with Vite. ([#8](https://github.com/nawasatwork/Stockroom/pull/8))
- Dashboard rewrite pointed at the wrong API domain. ([#9](https://github.com/nawasatwork/Stockroom/pull/9))

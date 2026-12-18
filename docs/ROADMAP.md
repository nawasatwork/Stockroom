# Roadmap

The single checklist for the project. Every milestone ends **deployed, tested and documented**. Each milestone starts with a design note in `docs/design/` and ADRs in `docs/adr/`, and ends with blog-post notes in `docs/blog/` about its hardest problem.

Legend: `[x]` done · `[ ]` to do

## M0: Foundation

- [x] Repository basics (`.gitignore`, `.gitattributes`, `.editorconfig`)
- [x] Design note and ADRs 0001–0005
- [x] pnpm workspace, pinned Node and pnpm versions, MIT licence
- [x] TypeScript strict config (ADR 0006: how TypeScript is run and built)
- [x] ESLint and Prettier
- [x] Docker Compose: MongoDB replica set, Redis, Mailpit, with health checks (object storage moved to M2: MinIO's images were removed from Docker Hub)
- [x] `packages/shared`: Problem Details error schema
- [x] API: env validation with zod (refuses to start on bad config)
- [x] API: app/server split, graceful shutdown
- [x] API: pino logging, request ID on every log line, secrets (headers, query strings) never logged
- [x] API: central error handling (RFC 9457 Problem Details), `docs/problems.md`
- [x] API: `/api/health` and `/api/ready`
- [x] Tests: unit and integration, `mongodb-memory-server` replica-set harness
- [x] Web: Vite, React, Router, TanStack Query, Tailwind skeleton showing API status
- [x] One-command local dev (`pnpm infra:up` + `pnpm dev`)
- [x] GitHub Actions CI: lint, format, typecheck, test, build
- [x] Deploy: API as a Vercel Function (ADR 0008), dashboard on Vercel with `/api` rewrite, Atlas, Upstash (live at https://stockroom-henna.vercel.app)
- [x] README setup steps, `ARCHITECTURE.md`, `SECURITY.md` started
- [x] Blog notes ([docs/blog/m0-notes.md](blog/m0-notes.md))

## M1: Auth, organisations and roles (done 2026-12-10)

- [x] Design note and ADRs 0009–0013 (sessions and tokens, CSRF, passwords, tenant isolation, rate limiting; Redis host was ADR 0007)
- [x] Register and login, passwords hashed with argon2 (Argon2id from `node:crypto`, ADR 0011)
- [x] Email verification (Mailpit locally, Resend in production; ADR 0014)
- [x] Short-lived access token + rotating refresh tokens in `httpOnly`, `Secure`, `SameSite` cookies
- [x] Refresh-token reuse detection: reuse revokes the whole token family (any old token, via the session key)
- [x] Documented CSRF strategy (ADR 0010), enforced by middleware
- [x] Password reset: hashed, single-use, expiring tokens; no user enumeration; signs out every device
- [x] Session list and "log out other devices"
- [x] Dashboard: sign-up, sign-in, email verification, password reset, organisations, members, invites, audit log, devices
- [x] Login rate limiting and lockout (per IP, per email + IP, fail closed)
- [x] Organisations (tenants), roles owner / admin / staff, email invites
- [x] Tenant isolation enforced in one central place; queries without a tenant fail loudly
- [x] Tests proving org A cannot read or change org B's data
- [x] Audit log of security-relevant events (account and session events; organisation events and the audit page come with PR 7 and 9)
- [x] Trusted-proxy configuration so rate limits see real client IPs (verified on Vercel)
- [x] Playwright end-to-end tests in CI: sign-up, verification, sign-in and sign-out, password reset, invites, and an outsider kept out
- [x] Demo shop seed: verified owner, admin and staff accounts, private logins (public read-only demo stays in M5)
- [x] Deploy, docs, blog notes ([docs/blog/m1-notes.md](blog/m1-notes.md)); production checked end to end (DEPLOYMENT.md)
- Stretch, deferred: TOTP two-factor sign-in (see Later)

## M2: Catalogue, inventory and orders

Design: [docs/design/m2-catalogue-orders.md](design/m2-catalogue-orders.md).

- [x] Design note and ADRs 0015–0018 (money, inventory and reservations, order state machine, object storage)
- [x] Money as integer minor units, one currency per shop; shared parse and format helpers; owner-only shop settings
- [x] Products and variants (SKU unique per shop, price, stock), draft / active / archived
- [x] Cursor pagination, search, filters, and the indexes they need
- [x] Stock adjustments with an append-only ledger
- [x] Dashboard catalogue: product list with search and filters, product page with variants, stock adjustments and stock history
- [x] Images: RustFS locally (MinIO's image was removed), Backblaze B2 in production (private bucket, signed URLs), presigned uploads validated by type, size and magic bytes
- [x] B2 bucket and keys in production; the scheduled storage sweep
- [x] Order state machine: pending → paid → fulfilled, cancel and refund; illegal transitions rejected
- [x] No overselling: reservations in a transaction with conditional updates; holds expire and are released
- [x] Concurrency test: many simultaneous checkouts for the last unit, exactly one succeeds
- [x] The scheduled backstop for expired holds, with the storage sweep: Vercel Schedules every 15 minutes
- [x] Staff orders in the dashboard
- [x] Public shop page per shop: products, cart, checkout, customer order page; abuse limits
- [x] Deploy, docs, blog notes ([docs/blog/m2-notes.md](blog/m2-notes.md)); dashboard pages loaded per route

## M3: Payments

- [x] Design note and ADRs (webhook idempotency, event ordering): [m3-payments.md](design/m3-payments.md), ADRs 0019 to 0021
- [x] Payment provider interface; a simulated provider for the always-on demo (Stripe doesn't support Pakistan, and its anonymous sandbox lasts 7 days); checkout opens the payment page
- [x] Stripe Checkout for orders (test mode)
- [x] Webhook endpoint with signature verification on the raw body
- [x] Idempotent event processing: processed event IDs stored, each event handled once; late payments refunded automatically
- [x] Full refunds (partial refunds: stretch); payment state synced with the order state machine
- [x] Tests replaying duplicate and out-of-order webhooks
- [x] Paying in the shop (demo payment page, return page, payment states) and refunds from the dashboard, in Playwright
- [x] Deploy, docs, blog notes

## M4: Background jobs and real-time

- [x] Design note and ADRs (worker hosting on free tier, outbox pattern, live updates): [m4-jobs-realtime.md](design/m4-jobs-realtime.md), ADRs 0022 to 0026
- [x] Background job runner: jobs in MongoDB, woken by Vercel Queues in production and a polling loop locally (ADR 0022)
- [x] CSV catalogue import: validation report, per-row errors, idempotent upserts by SKU, progress tracking
- [x] Transactional emails sent through the queue: account emails, invites, and order emails to customers
- [x] Transactional outbox: events written in the same transaction as the data change
- [x] Outgoing webhooks: HMAC-signed, retries with exponential backoff and jitter, dead-letter list, delivery log
- [x] Real-time: authenticated, org-scoped live order feed over Server-Sent Events (ADR 0025), and import progress
- [x] Deploy, docs, blog notes ([docs/blog/m4-notes.md](blog/m4-notes.md)); live updates measured in production (ADR 0025)

## M5: Public API, hardening and launch

Design: [docs/design/m5-public-api-launch.md](design/m5-public-api-launch.md).

- [x] Design note and ADRs 0027 to 0031 (API keys, rate limits, public API, public demo, error monitoring)
- [x] API keys: shown once, stored hashed, scoped, revocable
- [x] Sliding-window rate limits and a daily quota for the public API, `429` with proper headers
- [x] Reading through the public API: shop, products, variants, orders
- [x] Writing through the public API, with idempotency keys
- [x] OpenAPI documentation, with a page at `/developers`
- [x] Security pass: Helmet/CSP, NoSQL-injection protection, request size limits, dependency audit
- [x] Written threat model in `docs/SECURITY.md`
- [x] Sentry and structured logs in production (logs since M0; error reports on since 2026-12-17)
- [x] k6 load test with written-up results (on a development machine: Vercel allows load tests only on its Enterprise plan): [load/README.md](../load/README.md), product lists 16% faster ([#53](https://github.com/nawasatwork/Stockroom/pull/53))
- [x] Visual design pass over the dashboard and the public shop: one design system (colour, type, spacing, components), polished on phone and desktop, accessible, with empty and loading states (dashboard [#51](https://github.com/nawasatwork/Stockroom/pull/51), shop [#52](https://github.com/nawasatwork/Stockroom/pull/52))
- [x] Public read-only demo: one click from the front page, no account, sample data put back every night ([#52](https://github.com/nawasatwork/Stockroom/pull/52))
- [x] Production deploy and checks ([DEPLOYMENT.md](DEPLOYMENT.md#production-check-m5-2026-12-18)), polished README with architecture diagram and pictures ([#54](https://github.com/nawasatwork/Stockroom/pull/54))
- [x] Blog notes ([docs/blog/m5-notes.md](blog/m5-notes.md))

## Later (not now)

- TOTP two-factor sign-in with recovery codes (M1 stretch, deferred on 2026-12-10 to keep M1 small; to be tested with a phone)
- AI-generated product descriptions
- "Talk to your store data" assistant using retrieval-augmented generation (RAG)

## Non-goals

Microservices, Kubernetes, GraphQL, features added only for buzzwords.

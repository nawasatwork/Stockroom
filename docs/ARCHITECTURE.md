# Architecture

How Stockroom is put together today, and where the planned parts will go. It is updated at the end of every milestone. Decisions and their reasons live in the [ADRs](adr/), and per-milestone detail lives in the [design notes](design/).

**Current state:** M0 to M4 are built and in production: accounts and organisations, catalogue and orders, payments, background jobs, webhooks, imports and live updates. M5 (public API, hardening, launch) is next.

## System overview

```
                       production                                    local
browser ──► stockroom-henna.vercel.app (dashboard, static)       browser ──► Vite :5173
              └── /api/* rewrite ──► stockroom-neon-two.vercel.app          └── /api proxy ──► API :3000
                                       Express as a Vercel Function (sin1)                     ├──► MongoDB rs0 (Docker)
                                       ├──► MongoDB Atlas M0 (replica set)                     ├──► Redis (Docker)
                                       ├──► Upstash Redis (TLS)                                ├──► Mailpit (Docker)
                                       └──► Backblaze B2 (images)                              └──► RustFS :9000 (Docker)
browser ──► B2 / RustFS directly for image uploads and reads (presigned URLs, ADR 0018)
```

- **One origin for the browser.** The dashboard never calls the API's domain directly. Production uses a Vercel rewrite and local development uses the Vite proxy, so auth cookies stay first-party ([ADR 0005](adr/0005-free-tier-deployment-topology.md)).
- **A modular monolith.** There is one API, and inside it one folder per feature area under `apps/api/src/modules/`. There are no microservices: a small team gains nothing from network boundaries between modules (see the project's non-goals).
- **Free tiers with no payment card.** This shapes hosting: the API runs as a serverless function instead of a long-running process ([ADR 0008](adr/0008-api-on-vercel-functions.md)).

## Repository layout

```
apps/
  api/                Express 5 + Mongoose 9 (TypeScript, run directly by Node 26)
    api/index.js      Vercel Function: re-exports the bundled app (all /api/* rewritten here)
    src/
      app.ts          builds the Express app (middleware order lives here)
      server.ts       long-running entry: local dev, graceful shutdown
      serverless.ts   Vercel entry: lazy connections on first request
      config/         env validation (zod)
      db/             MongoDB and Redis connections + readiness checks
      lib/            logger, errors, request context, shutdown
      middleware/     request logging, error handling
      modules/        feature areas: health, auth, users, orgs (incl. invites), audit, mail, rate-limit
      demo/           the public demo: its names and masking, sample data and the nightly
                      reset (demo-shop.ts), the seed run by scripts/seed-demo.ts
    scripts/          one-off commands run with node (demo seed, load test data)
    test/             integration tests (supertest, mongodb-memory-server)
  web/                React 19 + Vite 8 + React Router + TanStack Query + Tailwind 4
packages/
  shared/             zod schemas shared by API and web (Problem Details, health, auth, orgs, invites)
e2e/                  Playwright tests: real browser, real API and dashboard, Mailpit
load/                 k6 load test: scenarios, a runner (`pnpm load`) and the written-up results
docs/                 ADRs, design notes, deployment, problems, this file
```

`packages/shared` is the contract between the API and the dashboard. The API builds responses that `satisfies` its types, and the dashboard validates every response with the same schemas before using it ([ADR 0002](adr/0002-monorepo-with-pnpm-workspaces.md)).

## Request lifecycle (API)

Middleware runs in this order ([app.ts](../apps/api/src/app.ts)). Before any of it, Express resolves `req.ip` from the trusted-proxy setting (`TRUST_PROXY`, ADR 0013).

1. **Request logging** (pino-http) assigns a request ID. It accepts a safe incoming `X-Request-Id` or generates a UUID, and returns it as a response header. Every log line for the request carries it. Sensitive headers are redacted and query strings are never logged.
2. **Request context** (AsyncLocalStorage) makes the request ID and logger available anywhere, without passing them through every function.
3. **Security headers** on every response: `no-store`, `nosniff`, a deny-all CSP, `no-referrer`.
4. **CSRF check** for `POST`/`PUT`/`PATCH`/`DELETE`: Fetch Metadata, then `Origin` ([ADR 0010](adr/0010-csrf-protection.md)).
5. **JSON only**: other body types get 415, then JSON is parsed with a 100 kB cap.
6. **Connect first** (serverless only) opens MongoDB and Redis on an instance's first request. Concurrent first requests share one attempt; if it fails the request gets a 503, and the next request tries again.
7. **Routes**: `/api/health` (liveness, never touches dependencies), `/api/ready` (pings every dependency, with a 2 s timeout each), `/api/auth/*`, `/api/me` and `/api/me/sessions`. Work that must not delay or reveal anything through the response, such as looking up an account to email, runs after it via `runAfterResponse` (`waitUntil` on Vercel, [ADR 0014](adr/0014-email-verification-and-password-reset.md)).
   Organisation routes (`/api/orgs/:orgId/...`) pass one more gate: the caller's membership is loaded (404 if none), and the rest of the request runs inside that organisation's **tenant context**, which every query on tenant-owned data is checked against ([ADR 0012](adr/0012-tenant-isolation.md)).
   `/api/cron/maintenance` is for the scheduler only (`Authorization: Bearer <CRON_SECRET>`): every 15 minutes it releases expired holds in every shop and sweeps storage ([maintenance.service.ts](../apps/api/src/modules/maintenance/maintenance.service.ts), DEPLOYMENT.md).
   **The demo's read-only rule** ([demo-read-only.ts](../apps/api/src/modules/auth/demo-read-only.ts), ADR 0030) sits between the routes that never look at a session (health, the public API, the shop, the scheduler, Stripe's webhook) and those that go by the dashboard's cookies (auth, sessions, organisations). For a demo visitor's session, it refuses everything but reads with `403 DEMO_READ_ONLY`, before any route runs.
   Public shop routes (`/api/shop/:slug/...`) need no sign-in: the shop is found by its slug (404 if closed or unknown) and each handler then runs in that shop's tenant context. The checkout calls the same `placeOrder` as staff orders ([shop.service.ts](../apps/api/src/modules/shop/shop.service.ts)). With the simulated provider on, the demo payment page's API lives under the shop too (`/api/shop/:slug/payments/simulated/:sessionId`).
8. **Not-found** and the **central error handler** turn every error into an RFC 9457 Problem Details response with a stable `code` and the `requestId`. Unknown errors become a 500 without internals ([ADR 0004](adr/0004-error-response-format.md), [problems.md](problems.md)).

## Dashboard

A React single-page app (Vite, React Router, TanStack Query, Tailwind). It holds no tokens: both auth cookies are `httpOnly`, and JavaScript never sees them.

- **One API client** ([api.ts](../apps/web/src/lib/api.ts)) for every request. It validates every response with the shared zod schemas and turns errors into `ApiError` with the Problem Details. On `401 UNAUTHENTICATED` it refreshes the session once and retries. Refreshes are serialised across tabs with Web Locks, and a tab that waited checks whether another tab refreshed meanwhile. Signing in takes the same lock, so a refused refresh can't delete its new cookies ([session-refresh.ts](../apps/web/src/lib/session-refresh.ts), ADR 0009).
- **Who is signed in** is one cached query, `GET /api/me`, which also lists the user's organisations. When a session ends, every cached page of data is dropped, and pages behind `RequireAuth` send the user to sign in.
- **The URL chooses the organisation**, mirroring the API: `/orgs/:orgId/products`, `/orders`, `/members`, `/invites`, `/webhooks`, `/api-keys`, `/audit`. List filters and searches live in the URL too, so a filtered list can be bookmarked.
- **Live orders:** the layout around the organisation's pages joins the live stream while an order page is open and someone is using it ([use-live-orders.ts](../apps/web/src/lib/use-live-orders.ts)). One tab per browser holds the connection ([live-tabs.ts](../apps/web/src/lib/live-tabs.ts)); a message only marks cached data as out of date, and the pages load it again through the normal API.
- **The public shop** (`/shop/:slug`, with `/cart` and `/order`) is a separate frame in the same app: no sign-in menu and no `/api/me` call, so a customer's visit never touches sessions. The cart lives in `localStorage`, one per shop. The customer's order page keeps its token in the URL fragment, because that address (also in their "order received" email) is their way back to the order.
- **Order buttons** come from the transition table in `@stockroom/shared`, the same one the API enforces, so the dashboard only offers what the member's role allows (ADR 0017).
- **Pages load on demand:** every route except the shell and the home page is a lazily loaded chunk ([router.tsx](../apps/web/src/router.tsx)), so the first download is mostly React, React Router, zod and TanStack Query.
- **Forms** are plain `<form>` elements, validated in the browser with the same shared schemas the API uses, for quick feedback. The API checks again.
- **Links from emails** (`/verify-email`, `/reset-password`, `/accept-invite`) read the token from the URL fragment and then remove it from the address bar and history.
- **The look** is defined once, as design tokens in Tailwind's `@theme` ([index.css](../apps/web/src/index.css)): the brand green, the page grey, corners, shadow, and the shop's picture corner and tints. The shared pieces in [ui.tsx](../apps/web/src/components/ui.tsx) (buttons, inputs, panels, `DataTable`, `FilterChips`, `EmptyState`, link styles) use them, and the pages use the pieces. The public shop has its own pieces in the "Market" look ([shop-ui.tsx](../apps/web/src/components/shop-ui.tsx): pill buttons and fields, round pictures) on the same tokens. No component library and no downloaded font: the system's own font is used. A shop's pages have a side menu that becomes wrapping rows on a phone; the orders list is grouped by day in the browser's time zone ([orders.ts](../apps/web/src/lib/orders.ts), `groupByDay`).

## Two entry points

|             | `server.ts`                                                            | `serverless.ts`                                   |
| ----------- | ---------------------------------------------------------------------- | ------------------------------------------------- |
| Used by     | local dev, tests, any process host                                     | Vercel Functions                                  |
| Connections | opened before listening                                                | opened on the first request                       |
| Shutdown    | SIGTERM: readiness fails, in-flight requests finish, connections close | handled by the platform                           |
| Runs as     | TypeScript via Node type stripping                                     | bundled by `vite build` into `dist/serverless.js` |

Both call the same `createApp()`, so routes and middleware are identical.

## Data

- **MongoDB as a replica set everywhere**: Docker locally, Atlas in production, an in-memory replica set in tests. Multi-document transactions only work on replica sets, and M2's "no overselling" depends on them ([ADR 0003](adr/0003-mongodb-replica-set.md)).
- **Email**: sent over HTTP with `fetch`, to Mailpit locally (inbox at http://localhost:8025) and Resend in production. Without a verified domain, Resend only delivers to the account owner (M1 design note).
- **Orders and stock**: placing an order reserves every line's stock with a conditional update ("only if this many are available"), in one transaction with the order, its number and the ledger entries, so the last unit can't be sold twice ([ADR 0016](adr/0016-inventory-and-reservations.md)). Status changes follow one table shared with the dashboard, each a conditional update on the current status ([ADR 0017](adr/0017-order-state-machine.md), [orders.service.ts](../apps/api/src/modules/orders/orders.service.ts)). Unpaid holds are released when someone next needs the stock or reads orders, with a scheduled run every 15 minutes as a backstop.
- **Payments** (M3): checkout places the order first (stock reserved, 40-minute hold), then opens the provider's payment page for 30 minutes. Providers sit behind one interface: a simulated provider for the always-on demo, and Stripe Checkout in test mode ([ADR 0019](adr/0019-payment-providers.md), [stripe-provider.ts](../apps/api/src/modules/payments/stripe/stripe-provider.ts)). Stripe's events arrive at a webhook whose signature is checked on the raw request body, so the JSON parser skips that one path ([stripe.routes.ts](../apps/api/src/modules/payments/stripe/stripe.routes.ts)). A provider event is processed exactly once: the session it names is fetched and decided on, and the event's record commits in the same transaction as the order change, under a unique index ([ADR 0020](adr/0020-webhook-processing.md), [payments.service.ts](../apps/api/src/modules/payments/payments.service.ts)). A payment for an order already cancelled is refunded automatically ([ADR 0021](adr/0021-payment-timing-and-refunds.md)). Owners and admins refund orders paid online through the provider: one refund at a time, keyed so it can't be paid out twice, and the order becomes refunded only when the provider confirms ([refunds.service.ts](../apps/api/src/modules/payments/refunds.service.ts)). The shop's pages send the customer to the payment page and bring them back to the order without the order's token ever reaching the provider.
- **Images**: S3-compatible storage through one client ([storage.ts](../apps/api/src/lib/storage.ts), `aws4fetch`): RustFS locally and in CI, Backblaze B2 in production. The browser uploads and reads directly with presigned URLs; the API only signs and checks ([ADR 0018](adr/0018-object-storage.md)).
- **Redis**: Upstash in production ([ADR 0007](adr/0007-hosted-redis.md)), for limits on sign-in and other public forms. The public API is counted in MongoDB instead.
- **Background jobs** ([ADR 0022](adr/0022-background-jobs.md), [jobs/](../apps/api/src/modules/jobs/)): a job is a document in MongoDB, written with the change that causes it. A queue message carries only its id and wakes a worker. In production that is Vercel Queues calling a second, private function ([api/jobs.js](../apps/api/api/jobs.js)); locally it is a loop in the API process. The runner claims the job with a conditional update and a lease, runs its handler, and on failure sets the next attempt with backoff. Jobs whose message was lost are found by the 15-minute maintenance run. Every email is such a job ([email-jobs.ts](../apps/api/src/modules/mail/email-jobs.ts)).
- **Events** ([ADR 0023](adr/0023-transactional-outbox.md), [events/](../apps/api/src/modules/events/)): placing an order and each change of its status insert an event and an `event.dispatch` job in the same transaction. If the process dies right after the commit, the job is still there. The dispatch creates the follow-up jobs (the customer's email and the shop's webhooks), each under a key made from the event, so running it twice tells nobody twice. The code that changes orders has no queue: it calls `ringJob`, which finds the doorbell in the request's or job's context ([request-context.ts](../apps/api/src/lib/request-context.ts)).
- **Catalogue import** ([ADR 0026](adr/0026-imports-and-stored-secrets.md), [imports/](../apps/api/src/modules/imports/)): the browser uploads the CSV file straight to storage, like an image. The `import.check` job reads it, compares it with the catalogue and writes one document per row saying what it would do. After a member confirms, `import.apply` jobs go through the rows. Each row's change and its "applied" mark commit in one transaction, so a job that dies can start again anywhere without setting a stock count back.
- **Live updates** ([ADR 0025](adr/0025-live-updates.md), [live/](../apps/api/src/modules/live/)): `GET /api/orgs/:orgId/stream` stays open for 110 seconds, reads the shop's new events every 2 seconds, and sends only their type and the order's id. Each read reaches back 10 seconds, because an event gets its id before its transaction commits. Each open stream has a record in `liveStreams`; deleting it ends the stream, which is how the browser says goodbye through a rewrite that hides disconnects, and how the limit of 3 per user is kept.
- **Outgoing webhooks** ([ADR 0024](adr/0024-outgoing-webhooks.md), [webhooks/](../apps/api/src/modules/webhooks/), [receiver's guide](WEBHOOKS.md)): the dispatch writes one delivery, with the exact body, and one `webhook.deliver` job for each endpoint that wants the event. The job signs the body with the endpoint's secret and sends it ([sender.ts](../apps/api/src/modules/webhooks/sender.ts)), up to eight times over about 28 hours, and records each attempt on the delivery, which is what the dashboard shows. The sender connects only to public addresses, checked inside the socket's own DNS lookup.
- **Public API** ([ADR 0029](adr/0029-public-api.md), [public-api/](../apps/api/src/modules/public-api/), [guide](API.md)): `/api/v1` is for other programs, with an API key instead of cookies. One list ([v1.ts](../apps/api/src/modules/public-api/v1.ts)) holds each route's address, permission, answer schema and handler, over the same services as the dashboard. In front of it, [api-auth.ts](../apps/api/src/modules/public-api/api-auth.ts) checks the key's form, finds its shop, counts the request and enters the shop's tenant context. The count is one atomic update of one document per shop that keeps the times of the last 60 requests ([api-limit.ts](../apps/api/src/modules/public-api/api-limit.ts), [ADR 0028](adr/0028-public-api-rate-limits.md)). The same list and its zod schemas make the OpenAPI document ([openapi.ts](../apps/api/src/modules/public-api/openapi.ts)), which the dashboard's `/developers` page draws. Placing an order and changing stock run through [idempotency.ts](../apps/api/src/modules/public-api/idempotency.ts): the request's key is claimed as the first write of the order's own transaction and the answer stored as the last, so there is never one without the other.

## Errors

Every error is logged once, at a level that says whose it is: 4xx answers, and things only someone else can fix, are warnings; 5xx answers, jobs that failed for good and failed maintenance steps are errors. The error reporter ([error-reports.ts](../apps/api/src/lib/error-reports.ts), [ADR 0031](adr/0031-error-monitoring.md)) listens to the logger, so whatever is logged as an error is also reported, and no code has to remember to. The SDK loads at the first error, because it would add a tenth of a second to every cold start. The dashboard has its own small reporter ([error-reports.ts](../apps/web/src/lib/error-reports.ts)); both share the list of what may leave ([shared](../packages/shared/src/error-reports.ts)).

## Configuration

All configuration comes from environment variables, validated by zod at startup ([env.ts](../apps/api/src/config/env.ts)). An invalid value stops the process with a list of the variable _names_ that are wrong, never their values. The exception is optional features the API can run without: the five `S3_*` image-storage settings, `CRON_SECRET` for scheduled maintenance, `PAYMENTS_PROVIDER` for online payments, `DATA_ENCRYPTION_KEY` for storing secrets (webhooks need it), `SENTRY_DSN` for error reports, and `LIVE_UPDATES`, which is on unless turned off. They are checked as a group and come out **on**, **off** (none set) or **misconfigured**; a misconfigured feature is logged as an error and switched off, and `/api/ready` lists each feature's state under `features`, so one bad value can't take the whole API down. Production secrets live only in Vercel's environment settings ([DEPLOYMENT.md](DEPLOYMENT.md)).

## Quality gates

- **CI** (GitHub Actions, on every PR and on `main`): lint (type-aware ESLint), Prettier, `tsc`, tests (with real MongoDB transactions and real Redis), build.
- **End-to-end** (GitHub Actions, separate job): Playwright drives Chromium through sign-up, verification, sign-in and sign-out, password reset, the invite journey, the catalogue, image uploads, a CSV import with mistakes, a staff order from placing to refund, and a customer's order from the public shop through the demo payment page to a refund, orders that appear in a second tab by themselves, signed webhooks arriving at a small local server, a program that reads the shop and places an order with an API key, a visitor in the public demo who can't change anything but can buy from the demo shop, and every main page of the dashboard, the demo and the shop checked with axe (WCAG 2.1 A and AA) and for sideways scrolling at phone width, against the real API and dashboard with MongoDB, Redis, Mailpit and RustFS from `docker compose`.
- **Load test** (by hand, `pnpm load`, not in CI): k6 in Docker against the API on a development machine; [results](../load/README.md).
- **Dependency audit** (GitHub Actions, on every PR and every Monday): fails when a package we use has a published vulnerability.
- **Vercel** builds a preview of both projects for every PR.

## Planned (later milestones)

Everything up to M4 is built; see the sections above.

| Milestone | Adds                                                            |
| --------- | --------------------------------------------------------------- |
| M5        | public API with keys, visual design pass, hardening, load tests |

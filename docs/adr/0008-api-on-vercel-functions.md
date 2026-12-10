# ADR 0008: Run the API as a Vercel Function

- **Status:** Accepted
- **Date:** 2026-12-10
- **Supersedes:** the API hosting row of [ADR 0005](0005-free-tier-deployment-topology.md) (Render). The same-origin `/api` proxy from ADR 0005 stays.

## Context

ADR 0005 put the API on Render's free web service. When creating the service, Render required a payment card for verification, both through a Blueprint and through a manually created web service. The project's hosting budget is strictly free with no card.

Other long-running hosts checked in December 2026 either require a card (Koyeb, Northflank, Fly.io after a short trial) or offer only a one-time trial credit (Railway, about one month). A portfolio deployment has to stay up indefinitely.

Vercel's Hobby plan needs no card, already hosts the dashboard, and runs Express as a Vercel Function: Node.js 26 is available, Fluid compute lets one function instance serve many requests (also concurrently) and keeps module-level state between them, and a request may run for up to 300 seconds with 2 GB of memory.

## Decision

The API is deployed as **its own Vercel project** (`stockroom-api`, Root Directory `apps/api`):

- `apps/api/api/index.js` is the function, and a rewrite in `apps/api/vercel.json` sends every `/api/*` path to it (see the second amendment). It exports the Express app, which is a plain `(req, res)` handler, so every request to `/api/**` reaches the normal Express routing. It imports the bundle `dist/serverless.js`, not the TypeScript source (see the amendment below).
- `src/serverless.ts` builds the app once per instance. It validates config on load, creates the logger and Redis client, and opens MongoDB and Redis **on the first request** (`ensureConnected`). Concurrent first requests share one connection attempt; a failed attempt is retried by the next request. Liveness (`/api/health`) never waits for connections.
- The function region is **Singapore (`sin1`)**, next to Atlas and Upstash, so API-to-database calls stay in one region.
- The dashboard project keeps its rewrite of `/api/*` to the API project. The browser still only talks to the dashboard's origin (ADR 0005), so cookies remain first-party.
- `src/server.ts` (long-running server with graceful shutdown) remains the entry for local development and for any future host that runs processes.

## Alternatives considered

- **Render with a card.** Keeps the original long-running design. Rejected: no card is available for verification.
- **Railway trial credit.** Long-running and no card, but the credit runs out in about a month.
- **API as a function inside the dashboard's Vercel project.** One project instead of two and no rewrite hop. Rejected: the API's dependencies, logs, environment variables and deploys would be mixed with the dashboard's, and its secrets would be visible to the frontend project.
- **Self-hosting with a tunnel.** Free, but the demo would depend on a personal machine being on.

## Consequences

Good:

- Free, no card, and cold starts of about a second instead of about a minute.
- No server to keep alive or restart; the platform scales instances with traffic.

Costs, and what they change in later milestones:

- **No long-running process.** Anything that must run outside a request has to be triggered by something:
  - **M4 background jobs:** a BullMQ worker needs a process that polls Redis constantly, which a function cannot be. M4 will use an HTTP-driven queue instead (for example Upstash QStash: it calls one of our endpoints for each job and retries with backoff), and keep the job logic itself platform-independent so a BullMQ worker could run it on a long-running host. Decided in the M4 design note.
  - **M4 real-time:** Socket.io needs persistent connections. Functions can stream responses but are capped at 300 seconds, so the live order feed will use Server-Sent Events with automatic reconnection (or a hosted pub/sub service). Decided in the M4 design note.
- **Graceful shutdown on SIGTERM** does not apply in production; the platform drains instances itself. It stays tested for the long-running entry.
- **Connections are per instance.** Several concurrent instances each hold their own MongoDB pool and Redis connection. Atlas M0 allows 500 connections, far above what a demo reaches, but pool sizes should stay modest.
- **Production runs a build step.** The API is bundled into one JavaScript file before deploy (amendment below), unlike local development and tests, which run the `.ts` source directly (ADR 0006).
- **Config is validated on the first request**, not at deploy time: a bad environment variable shows up as failing requests and a clear error in the function logs.

## Amendment (2026-12-10): bundle the function

The first deploy failed on every request with `ERR_MODULE_NOT_FOUND: Cannot find module '/var/task/apps/api/src/serverless.ts'`. Vercel compiles the function file itself, but leaves its relative `.ts` imports as they are, and the `.ts` sources it imports are not loadable at runtime. The assumption above ("compiled by Vercel") was wrong.

Fix: `vite build` (Vite 8, already used by the dashboard, added as an API dev dependency) bundles `src/serverless.ts` and the workspace package `@stockroom/shared` into `dist/serverless.js`. npm dependencies stay external and are traced into the function by Vercel. The function file is plain JavaScript because `dist/` only exists after the build, so a `.ts` file importing it would fail type checking on a clean checkout. `vercel.json` runs `pnpm run build`.

Alternatives: `rewriteRelativeImportExtensions` would fix only our own imports, not `@stockroom/shared`, which exports `.ts` source from `node_modules`. esbuild or tsup would work equally well but would add a new tool; Vite is already in the repo.

Verified on a preview deploy: `/api/health` and `/api/ready` return 200, with MongoDB Atlas and Upstash both up, and `/src/*` and `/dist/*` return 404.

## Amendment (2026-12-10): one function plus a rewrite, not a catch-all filename

The function was named `api/[...path].js`, expecting it to catch every path under `/api`. On a preview deploy, `/api/me` reached it but `/api/auth/login` got Vercel's own `NOT_FOUND` page: outside Next.js, that filename matched only **one** path segment. Every M0 route happened to be one segment deep (`/api/health`, `/api/ready`), so it went unnoticed until M1 added `/api/auth/*`.

Fix: the function is `api/index.js`, and `vercel.json` rewrites `/api/(.*)` to `/api`. A rewrite keeps the original URL in the request, so Express still sees `/api/auth/login` and routes normally. Verified on a preview: one-, two- and three-segment paths and query strings reach Express (`instance` in error responses shows the original path), and static `public/` files are still served directly.

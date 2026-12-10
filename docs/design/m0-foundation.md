# M0 design note: Foundation

- **Status:** In progress
- **Date:** 2026-12-05
- **Related ADRs:** [0002 monorepo](../adr/0002-monorepo-with-pnpm-workspaces.md), [0003 MongoDB replica set](../adr/0003-mongodb-replica-set.md), [0004 error format](../adr/0004-error-response-format.md), [0005 deployment](../adr/0005-free-tier-deployment-topology.md)

## Goal

A codebase that a team could work in, before any product feature exists. M0 is done when:

1. `docker compose up -d` followed by `pnpm dev` runs the whole system locally.
2. CI (lint, format check, typecheck, test, build) is green on every pull request.
3. The API's `/api/health` is live on Vercel (ADR 0008) and the dashboard on Vercel shows it through the `/api` proxy.
4. The README explains setup from a fresh clone.

## Out of scope

Users, auth, any business data. Those start in M1.

## Components

```
browser ──► Vite dev server (local) / Vercel (prod) ──/api/*──► Express API ──► MongoDB
                                                                     └────────► Redis
Local only: Mailpit (catches outgoing email)
```

| Piece                 | Why it exists in M0                                                                                                          |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| MongoDB (replica set) | The API's database. Replica set so transactions work (ADR 0003).                                                             |
| Redis                 | Needed from M1 (rate limiting) and M4 (job queue). Started now so `/api/ready` can check it and the setup is complete.       |
| Mailpit               | A fake email server with a web inbox. Every email the app sends locally lands there instead of a real mailbox. Used from M1. |

Object storage (an S3-compatible server for image uploads) was planned as MinIO, but MinIO's Docker Hub images were deleted in September 2026. It is only needed from M2, so the choice moves to an M2 ADR.

## Request lifecycle in the API

Every request passes through the same middleware, in this order:

1. **Request ID and logging** (pino-http, `src/middleware/request-logging.ts`).
   - If the incoming request has an `X-Request-Id` header in a safe format (letters, digits, `-`, `_`, at most 64 characters), reuse it; otherwise generate a UUID. Returned in the `X-Request-Id` response header.
   - _Why validate the incoming header?_ It ends up in logs. An unchecked value could be enormous or contain newlines that forge fake log lines.
   - `req.log` is a child logger that adds `requestId` to every line written during the request.
   - One summary line per finished request: method, path, status, duration, request ID. Level by status: 5xx `error`, 4xx `warn`, otherwise `info`. `GET /api/health` is not logged (uptime monitors call it constantly).
   - **Never logged:** the `Authorization`, `Cookie` and `X-Api-Key` headers and the `Set-Cookie` response header (redacted), and query strings (the request serializer logs the path only), because query strings can carry tokens.
2. **Request context** (`src/lib/request-context.ts`). The request ID and logger are stored in an `AsyncLocalStorage` context, a Node feature that keeps a value available to all code running for this request, including `await`ed code, without passing it as a parameter. M1 adds the user and organisation here.
3. **Body parsing**, JSON only, 100 kB limit.
4. **Routes**, all under `/api` (one prefix for the Vite dev proxy and the Vercel rewrite, ADR 0005).
5. **404 handler** for unknown routes.
6. **Error handler** (the only place error responses are written, ADR 0004, codes in [problems.md](../problems.md)):
   - `AppError` (an expected error we threw on purpose) → its status and code.
   - `ZodError` (validation failed) → `400 VALIDATION_FAILED` with field errors.
   - Malformed JSON body → `400 MALFORMED_JSON`; body over the limit → `413 PAYLOAD_TOO_LARGE`.
   - Anything else → client gets a generic `500 INTERNAL_ERROR`; the error and stack are attached to the request's log line at `error` level.
   - `instance` is the path without its query string.

Express 5 forwards errors thrown in `async` handlers to the error handler automatically (Express 4 did not, which is why old code wraps every handler). Confirmed by a test that throws from an `async` route.

## Configuration

All configuration comes from environment variables, validated by one zod schema at startup (`apps/api/src/config/env.ts`).

- Invalid or missing config: the process prints which variables are wrong (**names only, never values**, because values may be secrets) and exits with a non-zero code. A misconfigured app must never half-start.
- The rest of the code imports a typed, frozen `env` object; nothing else reads `process.env`. This makes config greppable and testable.
- Locally, values come from `apps/api/.env` (git-ignored), loaded with Node's built-in `--env-file` flag; `.env.example` documents every variable.

Initial variables: `NODE_ENV`, `PORT`, `LOG_LEVEL`, `MONGODB_URI`, `REDIS_URL`.

## Health and readiness

Two endpoints because they answer different questions:

- `GET /api/health` ("liveness"): _is the process alive?_ Always `200` if the server can answer. It must **not** check the database: if MongoDB goes down, restarting the API would not fix it, and a platform that restarts on failed liveness checks would just restart it over and over.
- `GET /api/ready` ("readiness"): _can this instance serve traffic right now?_ Runs each check with a 2-second timeout (a dependency that hangs counts as down): MongoDB connection state and ping, Redis `PING`, and "not shutting down". `200` if all pass; otherwise `503 SERVICE_UNAVAILABLE` naming what is down. Error details (which may include hostnames) go to the logs only.

## Two entry points: long-running and serverless

Production runs the API as a Vercel Function ([ADR 0008](../adr/0008-api-on-vercel-functions.md)); local development runs a normal long-running server. Both use the same `createApp()`.

|             | `src/server.ts` (local, any process host) | `src/serverless.ts` (Vercel)                                                                                            |
| ----------- | ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Config      | Validated at startup; exit 1 if invalid   | Validated when the instance loads; requests fail with a clear log if invalid                                            |
| Connections | Opened before listening                   | Opened by the first request that needs them (`ensureConnected`), shared by concurrent requests, retried after a failure |
| Shutdown    | Graceful on `SIGTERM` / `SIGINT`          | Managed by the platform                                                                                                 |

## Startup and graceful shutdown (long-running entry)

- **Startup:** validate config → connect MongoDB (5-second server-selection timeout) and Redis → start listening. If a connection fails at startup, log `fatal` and exit 1; the platform restarts us.
- **Shutdown** on `SIGTERM` (sent by process hosts when stopping or redeploying) or `SIGINT` (Ctrl+C), in `src/lib/shutdown.ts`: readiness turns `503` immediately, the server stops accepting new connections and lets in-flight requests finish, MongoDB and Redis are closed in order, exit 0. If that takes longer than 10 seconds, a timer forces exit 1. A second signal during shutdown is ignored.
- The shutdown logic receives the server, the resources to close and the `exit` function as parameters, so tests exercise it directly. (On Windows, Node cannot deliver real `SIGTERM` to a process, so signal-based tests would not run locally.)
- `unhandledRejection` and `uncaughtException`: log at `fatal` level and exit. After an unexpected exception the process state is unknown; continuing is riskier than restarting.

## TypeScript

- Strict mode plus `noUncheckedIndexedAccess` (indexing an array or record may return `undefined`, so you must check) and `exactOptionalPropertyTypes`.
- Shared settings in `tsconfig.base.json`; each package extends it.
- Node runs the API's `.ts` files directly (type stripping) in development and tests; in production `vite build` bundles the serverless entry into `dist/serverless.js` (ADR 0008 amendment). `tsc` only type-checks. TypeScript is pinned to 6.0 until `typescript-eslint` supports 7. See [ADR 0006](../adr/0006-typescript-toolchain.md).

## Testing

| Level       | Tool                                                                                                                   | In M0                                                                                                                                                                     |
| ----------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit        | Vitest                                                                                                                 | env validation, request-ID parsing, error mapping                                                                                                                         |
| Integration | Vitest + supertest against the Express app (no network port), MongoDB from `mongodb-memory-server` in replica-set mode | `/api/health`, `/api/ready` (up, down, hanging), 404/400/413 shapes, 500 hides internals, request IDs, secrets never logged, real MongoDB transactions, graceful shutdown |
| End to end  | Playwright                                                                                                             | Starts in M1 (there is no user flow yet)                                                                                                                                  |

`app.ts` builds the Express app without calling `listen()`; `server.ts` does the listening. That split is what lets supertest call the app directly in tests.

## CI (GitHub Actions)

On every push and pull request: install with a frozen lockfile → lint → format check → typecheck → test → build. Node version from `.nvmrc`. The pnpm store and the MongoDB binary used by `mongodb-memory-server` are cached between runs.

## Risks and open questions

- **Node 26 on Vercel.** Listed as available for functions (December 2026); fallback is Node 24 LTS.
- **Docker on Windows.** Docker Desktop must be running before `docker compose up`.
- **Hosting changed during M0.** Render required a payment card, so the API moved to Vercel Functions (ADR 0008).

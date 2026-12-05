# M0 design note: Foundation

- **Status:** In progress
- **Date:** 2026-12-05
- **Related ADRs:** [0002 monorepo](../adr/0002-monorepo-with-pnpm-workspaces.md), [0003 MongoDB replica set](../adr/0003-mongodb-replica-set.md), [0004 error format](../adr/0004-error-response-format.md), [0005 deployment](../adr/0005-free-tier-deployment-topology.md)

## Goal

A codebase that a team could work in, before any product feature exists. M0 is done when:

1. `docker compose up -d` followed by `pnpm dev` runs the whole system locally.
2. CI (lint, format check, typecheck, test, build) is green on every pull request.
3. The API's `/health` is live on Render and the dashboard on Vercel shows it through the `/api` proxy.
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
| Redis                 | Needed from M1 (rate limiting) and M4 (job queue). Started now so `/ready` can check it and the setup is complete.           |
| Mailpit               | A fake email server with a web inbox. Every email the app sends locally lands there instead of a real mailbox. Used from M1. |

Object storage (an S3-compatible server for image uploads) was planned as MinIO, but MinIO's Docker Hub images were deleted in September 2026. It is only needed from M2, so the choice moves to an M2 ADR.

## Request lifecycle in the API

Every request passes through the same middleware, in this order:

1. **Request ID.** If the incoming request has an `X-Request-Id` header in a safe format (letters, digits, `-`, `_`, at most 64 characters), reuse it; otherwise generate a UUID. The ID is stored in an `AsyncLocalStorage` context, a Node feature that keeps a value available to all code running for this request, including `await`ed code, without passing it as a parameter. It is also returned in the `X-Request-Id` response header.
   - _Why validate the incoming header?_ It ends up in logs. An unchecked value could be enormous or contain newlines that forge fake log lines.
2. **Request logging** (pino-http). One structured JSON line per finished request: method, path, status, duration, request ID. The `Authorization` and `Cookie` headers and the `Set-Cookie` response header are **redacted**: secrets must never reach logs.
3. **Body parsing**, with a size limit.
4. **Routes.**
5. **404 handler** for unknown routes.
6. **Error handler** (the only place error responses are written, ADR 0004):
   - `AppError` (an expected error we threw on purpose) → its status and code.
   - `ZodError` (validation failed) → `400 VALIDATION_FAILED` with field errors.
   - Malformed JSON body → `400 MALFORMED_JSON`.
   - Anything else → logged with its stack trace at `error` level, client gets a generic `500 INTERNAL_ERROR`.

Express 5 forwards errors thrown in `async` handlers to the error handler automatically (Express 4 did not, which is why old code wraps every handler). Version and behaviour to be confirmed against current docs when the API is scaffolded.

## Configuration

All configuration comes from environment variables, validated by one zod schema at startup (`apps/api/src/config/env.ts`).

- Invalid or missing config: the process prints which variables are wrong (**names only, never values**, because values may be secrets) and exits with a non-zero code. A misconfigured app must never half-start.
- The rest of the code imports a typed, frozen `env` object; nothing else reads `process.env`. This makes config greppable and testable.
- Locally, values come from `apps/api/.env` (git-ignored), loaded with Node's built-in `--env-file` flag; `.env.example` documents every variable.

Initial variables: `NODE_ENV`, `PORT`, `LOG_LEVEL`, `MONGODB_URI`, `REDIS_URL`.

## Health and readiness

Two endpoints because they answer different questions:

- `GET /health` ("liveness"): _is the process alive?_ Always `200` if the server can answer. It must **not** check the database: if MongoDB goes down, restarting the API would not fix it, and a platform that restarts on failed liveness checks would just restart it over and over.
- `GET /ready` ("readiness"): _can this instance serve traffic right now?_ Pings MongoDB and Redis with a short timeout. `200` if both answer, `503` with which dependency failed if not.

Which of the two Render's health check should use is decided at deploy time, after checking how Render reacts to a failing check.

## Startup and graceful shutdown

- **Startup:** validate config → connect MongoDB and Redis → start listening. If a connection fails at startup, exit with an error; the platform restarts us.
- **Shutdown** on `SIGTERM` (sent by Render during deploys) or `SIGINT` (Ctrl+C): stop accepting new connections, let in-flight requests finish, close MongoDB and Redis, exit. If that takes longer than 10 seconds, force exit.
- `unhandledRejection` and `uncaughtException`: log at `fatal` level and exit. After an unexpected exception the process state is unknown; continuing is riskier than restarting.

## TypeScript

- Strict mode plus `noUncheckedIndexedAccess` (indexing an array or record may return `undefined`, so you must check) and `exactOptionalPropertyTypes`.
- Shared settings in `tsconfig.base.json`; each package extends it.
- Node runs the API's `.ts` files directly (type stripping) in development and production; `tsc` only type-checks. TypeScript is pinned to 6.0 until `typescript-eslint` supports 7. See [ADR 0006](../adr/0006-typescript-toolchain.md).

## Testing

| Level       | Tool                                                                                                                   | In M0                                                                                      |
| ----------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Unit        | Vitest                                                                                                                 | env validation, request-ID parsing, error mapping                                          |
| Integration | Vitest + supertest against the Express app (no network port), MongoDB from `mongodb-memory-server` in replica-set mode | `/health`, `/ready` (up and down), 404 shape, 500 shape hides internals, request ID echoed |
| End to end  | Playwright                                                                                                             | Starts in M1 (there is no user flow yet)                                                   |

`app.ts` builds the Express app without calling `listen()`; `server.ts` does the listening. That split is what lets supertest call the app directly in tests.

## CI (GitHub Actions)

On every push and pull request: install with a frozen lockfile → lint → format check → typecheck → test → build. Node version from `.nvmrc`. The pnpm store and the MongoDB binary used by `mongodb-memory-server` are cached between runs.

## Risks and open questions

- **Node 26 support on Render and Vercel.** To confirm at deploy time; fallback is Node 24 LTS.
- **Docker on Windows.** Docker Desktop must be running before `docker compose up`.
- **Render health check path.** See above.

# M0 notes: the foundation, and what broke on the way

Raw notes for a blog post. The polished post comes later. The structure for each problem: symptom, cause, fix, lesson.

## 1. The hardest one: "works locally" is not "works on Vercel"

**Symptom.** The first production deploy built successfully, but every `/api/*` request returned `500 FUNCTION_INVOCATION_FAILED`. The runtime log:

```
Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/var/task/apps/api/src/serverless.ts'
imported from /var/task/apps/api/api/[...path].js
```

**Cause.** Locally, Node 26 runs TypeScript directly by stripping types, and our imports use real file names (`./app.ts`) because Node requires that ([ADR 0006](../adr/0006-typescript-toolchain.md)). Vercel compiles the _function file_ to `.js`, but leaves its import specifiers alone, so the compiled function still asked for `serverless.ts`, which cannot be loaded at runtime. There was a second trap behind it: the workspace package `@stockroom/shared` exports `.ts` source from `node_modules`, so even rewriting `.ts` to `.js` in our own imports would not have been enough.

**Fix.** Bundle the serverless entry with Vite (already in the repo for the dashboard): our code and `@stockroom/shared` go into one `dist/serverless.js`, and npm packages stay external. The function file became a one-line plain JS re-export. It is JS rather than TS because `dist/` exists only after a build, and a `.ts` import of it would fail type checking on a clean checkout.

**How it was verified.** A local smoke test loaded the exact function file, then a Vercel _preview_ deploy was checked before anything went to production: health 200, readiness 200 with Atlas and Upstash up, and source paths 404.

**Lessons.**

- I had written "TypeScript is compiled by Vercel" in ADR 0008 as fact. It was an assumption, and the ADR now has a dated amendment saying it was wrong. Writing the assumption down made it easy to find.
- The runtime log answered in one line what guessing at the build log could not. Vercel Hobby keeps runtime logs for only about 30 minutes: trigger a request, then read the logs.
- Test on a preview deploy, not on production.

## 2. A logging leak found by running the server by hand

All tests passed, but running the server and sending `GET /api/nope?token=secret` showed the token in two places: the access log line and the `instance` field of the 404 response. Tokens end up in URLs more often than anyone plans (password reset links, OAuth callbacks). Fix: a custom pino request serializer that drops the query string, and `instance` built from the path only. A regression test was first seen to fail without the fix. **Lesson:** look at real output, not just assertions; tests only check what you thought of.

## 3. Free hosting shaped the architecture

- The plan was a long-running API on Render. Render's free plan asked for a card, and the budget rule is no card, so the API moved to Vercel Functions ([ADR 0008](../adr/0008-api-on-vercel-functions.md)). The consequences were written down _before_ coding: connections open lazily on the first request, graceful shutdown applies only to the local entry, M4 must use an HTTP-driven queue instead of a BullMQ worker, and SSE instead of Socket.io.
- **Same-origin through a rewrite** ([ADR 0005](../adr/0005-free-tier-deployment-topology.md)): `vercel.app` is on the Public Suffix List, so `a.vercel.app` and `b.vercel.app` are different _sites_. If the dashboard called the API domain directly, M1's refresh cookie would be third-party and browsers would drop it. The dashboard rewrites `/api/*` to the API, so the browser only ever sees one origin, exactly like the Vite proxy locally.
- **Atlas open to `0.0.0.0/0`**: Vercel has no fixed outbound IP on the free plan. Accepted, with mitigations, in [SECURITY.md](../SECURITY.md).

## 4. Smaller things worth a paragraph each

- **Serverless cold start and connections.** `ensureConnected` stores one promise, so five concurrent first requests share one connection attempt (there is a test for this). A failed attempt clears the promise, so the next request retries instead of being stuck with a cached failure.
- **Liveness vs readiness.** `/api/health` never touches dependencies: if it did, a database blip would make the platform restart healthy instances. `/api/ready` checks each dependency with a 2-second timeout.
- **Replica set everywhere.** Transactions need a replica set, so local Docker, CI (in-memory server) and Atlas all run one. "No overselling" in M2 depends on transactions, and they are tested against a real MongoDB, not mocks.
- **TypeScript 6, not 7.** TypeScript 7 is out, but typescript-eslint cannot use it yet (TypeScript 7 has no JavaScript API). Pinned to 6.0 with the reason in ADR 0006.
- **Supply chain defaults bit, usefully.** pnpm refused a library's install script until it was explicitly allowed, and refused a version published that same day. Both were turned into explicit, commented config.
- **Tooling on Windows.** PowerShell 5.1's `Set-Content` rewrote UTF-8 arrows as mojibake (`â†’`) in a merged doc. It was caught and fixed in the next PR; files are now written with tools that keep UTF-8 intact.

## Numbers at the end of M0

- 55 tests (API 47, shared 4, web 4), running against real MongoDB transactions and real Redis in CI.
- 8 ADRs.
- Production: dashboard https://stockroom-henna.vercel.app, API reached through `/api` on the same origin.

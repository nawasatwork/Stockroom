# ADR 0007: Upstash for hosted Redis until M4

- **Status:** Accepted (the API now runs on Vercel per [ADR 0008](0008-api-on-vercel-functions.md), so `REDIS_URL` lives in Vercel's settings, not Render's)
- **Date:** 2026-12-09
- **Completes:** the Redis row of [ADR 0005](0005-free-tier-deployment-topology.md), which deferred the choice to M1

## Context

The deployed API connects to Redis at startup and reports it in `/api/ready`, so production needs a Redis server from M0, not M1. It must be free, require no payment card, and support TLS (the connection crosses the public internet).

What Redis is used for, by milestone:

| Milestone | Use                             | Load                                                             |
| --------- | ------------------------------- | ---------------------------------------------------------------- |
| M0        | Readiness ping                  | A few commands per minute while someone has the status page open |
| M1        | Login rate limiting and lockout | A few commands per login attempt                                 |
| M4        | BullMQ job queues               | Constant: workers poll Redis even when idle                      |

The two free options compared in ADR 0005 (December 2026, third-party summaries; check vendor pages before relying on them):

- **Upstash free:** 256 MB, about 500,000 commands per month, TLS always on, no card.
- **Redis Cloud free:** 30 MB, no monthly command cap, but limited to 30 connections and about 100 operations per second.

## Decision

Use **Upstash free** for M0 to M3. The connection string is a `rediss://` URL (the double "s" means TLS), set as `REDIS_URL` in Render.

Revisit in the M4 design note, before BullMQ is added. An idle BullMQ worker alone can use a large share of a 500,000-commands-per-month budget, so M4 will measure real command usage and either tune BullMQ's polling, switch to Redis Cloud's free plan, or run the queue differently. Only `REDIS_URL` changes; the code does not.

## Alternatives considered

- **Redis Cloud free now.** No command meter, which suits BullMQ, but 30 MB and 30 connections are tight, and nothing before M4 needs its advantage. Kept as the M4 fallback.
- **No Redis in production until M1.** Would need conditional code paths (Redis optional in some environments), which is exactly the kind of difference between environments that hides bugs.
- **Render Key Value.** Render's own Redis-compatible service; its free plan has historically had no persistence. Not evaluated further, because a queue that loses jobs on restart is unacceptable from M4.

## Consequences

- Production Redis is on the public internet behind a password and TLS. The password lives only in Render's environment settings.
- ioredis 6 uses the RESP3 protocol by default. If Upstash rejects it, set `protocol: 2` in `src/db/redis.ts` (one line); verified on first deploy.
- Command usage must be watched from M4 onwards (Upstash dashboard).

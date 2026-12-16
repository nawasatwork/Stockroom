# ADR 0013: Rate limiting and login lockout in Redis, keyed by the real client IP

- **Status:** Accepted (2026-12-10)
- **Date:** 2026-12-10

## Context

Login, registration and password-reset endpoints attract password guessing, credential stuffing (passwords leaked from other sites) and email bombing. Limits must:

- be shared across serverless instances (ADR 0008), so they cannot live in memory;
- use the **real client IP**. On 2026-12-10 we verified that on Vercel the API receives the caller's real IP in `X-Forwarded-For`, whether called directly or through the dashboard rewrite, and that a forged `X-Forwarded-For` is overwritten by Vercel;
- stay within Upstash's free 500,000 commands per month (ADR 0007);
- not let an attacker lock a real user out simply by typing wrong passwords for that user's email.

## Decision

- **Fixed-window counters in Redis**, one small Lua script, `INCR` plus `PEXPIRE` on the first hit, run atomically with `EVALSHA`. That is one command per check. Responses include `RateLimit-Policy` and `RateLimit` headers (IETF draft) and, when limited, a 429 Problem Details response with `Retry-After`.
- **Limits** (tuned later from data):

| Endpoint                                          | Key                       | Limit                                                                                        |
| ------------------------------------------------- | ------------------------- | -------------------------------------------------------------------------------------------- |
| `POST /auth/login`                                | IP                        | 20 per 10 minutes                                                                            |
| `POST /auth/login`                                | email + IP, failures only | 5 per 15 minutes, then that email is blocked **from that IP** for 15 minutes                 |
| `POST /auth/login`                                | email, failures only      | 50 per hour across all IPs (slows distributed guessing), then delays rather than a hard lock |
| `POST /auth/register`                             | IP                        | 5 per hour                                                                                   |
| `POST /auth/forgot-password`, verification resend | IP, and email             | 5 per hour each (stops email bombing)                                                        |
| `POST /auth/refresh`                              | IP                        | 60 per minute                                                                                |

- **Lockout is per email and IP, not per email alone**, so a stranger cannot lock a real user out. Only the attacker's own IP gets blocked for that account. The per-email limit across all IPs slows guessing with a short delay instead of blocking.
- **Per-email limits on outgoing email are silent** (amended 2026-12-10, [ADR 0014](0014-email-verification-and-password-reset.md)): over 5 account emails per hour to one address, the API still answers 202 but sends nothing. A 429 there would let anyone probe, or trip, the limit for someone else's address. The per-IP limits on those endpoints still answer 429.
- **When Redis is unavailable, auth endpoints fail closed** (503): an outage must not switch brute-force protection off. Everything else keeps working without Redis.
- **Client IP:** Express's `trust proxy` is set from config. In production we trust Vercel's `X-Forwarded-For` (Vercel overwrites it); locally we trust only loopback (the Vite proxy). IPv6 addresses are grouped by `/64` for limiting, because one user often controls a whole `/64`.
- **Only auth endpoints are limited in M1** (the command budget). The public API in M5 gets per-key limits, designed then.

## Alternatives considered

- **`rate-limiter-flexible` or `express-rate-limit` with a Redis store.** Both are good. But the logic we need is one atomic Lua script plus the key policy above, about 40 lines, fully tested and explainable line by line. That beats a dependency and its configuration surface. Revisit if we need sliding windows or token buckets.
- **Sliding-window log** (a sorted set per key). More precise, but several commands per check (`ZADD`, `ZREMRANGEBYSCORE`, `ZCARD`) against a fixed command budget. Fixed windows allow up to twice the limit at a window boundary, which is acceptable for these limits.
- **Upstash's HTTP rate-limit SDK.** It would tie the code to Upstash; ours works with any Redis.
- **Vercel's firewall rate limiting.** Not configurable per account or email, and it depends on the plan.

## Consequences

- Rate-limit decisions are logged at `info` with key type and outcome (never the email in clear text: it is hashed for the log), and lockouts become audit events.
- Tests use the real Redis from Docker Compose and CI, not a mock.
- Monthly Upstash command usage is checked when M1 is deployed and recorded in the deploy notes.

## Amendment (2026-12-10): as built

- **`EVAL`, not `EVALSHA`.** The scripts are about 150 bytes and take one round trip either way. Caching by SHA would add a fallback path for a script-cache miss for no measurable gain.
- **Only `Retry-After` is sent.** The IETF `RateLimit` and `RateLimit-Policy` headers are still a draft whose format has changed between versions; they will be added for the public API (M5) once settled.
- **A lockout is its own key.** The fifth failure sets a 15-minute lock key and clears the failure counter, so a lockout lasts the full 15 minutes from the last failure rather than whatever remained of the counting window.
- **Commands per sign-in:** the per-IP hit, one round trip that peeks at the lock and the per-email counter, then either one reset (success) or two hits (failure). That is 4 to 5 calls. Corrected on 2026-12-16: Upstash also counts every command inside a script, so a hit is about 3 commands and a peek 3, which makes roughly 12 per sign-in. The free 500,000 commands a month then allow roughly 40,000 sign-ins, not the 100,000 first written here.
- **Verified against Upstash on a preview:** five wrong passwords, then the correct one got 429 with `Retry-After: 895`.
- **Tests:** the Redis store is tested against real Redis (50 concurrent hits produce counts 1 to 50 exactly, and the TTL is set). Rules that are not about storage use an in-memory store with the same behaviour.

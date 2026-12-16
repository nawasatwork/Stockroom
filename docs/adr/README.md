# Architecture decision records

Why each significant decision was made. Format and rules: [ADR 0001](0001-record-architecture-decisions.md).

| #                                                     | Decision                                                                             | Status                                |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------- |
| [0001](0001-record-architecture-decisions.md)         | Record architecture decisions                                                        | Accepted                              |
| [0002](0002-monorepo-with-pnpm-workspaces.md)         | Monorepo with pnpm workspaces                                                        | Accepted                              |
| [0003](0003-mongodb-replica-set.md)                   | MongoDB, always run as a replica set                                                 | Accepted                              |
| [0004](0004-error-response-format.md)                 | Error responses use RFC 9457 Problem Details                                         | Accepted                              |
| [0005](0005-free-tier-deployment-topology.md)         | Free-tier deployment with a same-origin API proxy                                    | Accepted; API host superseded by 0008 |
| [0006](0006-typescript-toolchain.md)                  | TypeScript toolchain: Node runs `.ts` directly, `tsc` only type-checks               | Accepted                              |
| [0007](0007-hosted-redis.md)                          | Upstash for hosted Redis until M4                                                    | Accepted                              |
| [0008](0008-api-on-vercel-functions.md)               | Run the API as a Vercel Function                                                     | Accepted                              |
| [0009](0009-sessions-and-tokens.md)                   | Sessions: short-lived access token, rotating refresh token, httpOnly cookies         | Accepted                              |
| [0010](0010-csrf-protection.md)                       | CSRF protection with SameSite cookies and Fetch Metadata                             | Accepted                              |
| [0011](0011-password-hashing.md)                      | Passwords hashed with Argon2id from node:crypto                                      | Accepted                              |
| [0012](0012-tenant-isolation.md)                      | Tenant isolation enforced centrally in the data layer                                | Accepted                              |
| [0013](0013-rate-limiting.md)                         | Rate limiting and login lockout in Redis                                             | Accepted                              |
| [0014](0014-email-verification-and-password-reset.md) | Email verification and password reset                                                | Accepted                              |
| [0015](0015-money.md)                                 | Money as integer minor units, one currency per shop                                  | Accepted                              |
| [0016](0016-inventory-and-reservations.md)            | Inventory with reservations, and no overselling                                      | Accepted                              |
| [0017](0017-order-state-machine.md)                   | Orders follow one explicit state machine                                             | Accepted                              |
| [0018](0018-object-storage.md)                        | Product images in S3-compatible storage (RustFS locally, Backblaze B2 in production) | Accepted                              |
| [0019](0019-payment-providers.md)                     | Payments behind a provider interface: Stripe (test mode) and a simulated provider    | Accepted                              |
| [0020](0020-webhook-processing.md)                    | Payment webhooks: verified on the raw body, processed once, reconciled from state    | Accepted                              |
| [0021](0021-payment-timing-and-refunds.md)            | Payment timing, late payments and refunds                                            | Accepted                              |
| [0022](0022-background-jobs.md)                       | Background jobs in MongoDB, woken by Vercel Queues                                   | Accepted                              |
| [0023](0023-transactional-outbox.md)                  | Business events are written with the change they describe                            | Accepted                              |
| [0024](0024-outgoing-webhooks.md)                     | Outgoing webhooks follow Standard Webhooks, and only reach public addresses          | Accepted                              |
| [0025](0025-live-updates.md)                          | Live updates over Server-Sent Events, within a compute budget                        | Accepted                              |
| [0026](0026-imports-and-stored-secrets.md)            | Imports in checked, resumable chunks; stored secrets are encrypted                   | Accepted                              |
| [0027](0027-api-keys.md)                              | API keys belong to a shop, are stored hashed, and have scopes                        | Proposed                              |
| [0028](0028-public-api-rate-limits.md)                | The public API: a sliding window and a daily quota per shop                          | Proposed                              |
| [0029](0029-public-api.md)                            | A small, versioned public API, described by the schemas that check it                | Proposed                              |
| [0030](0030-public-demo.md)                           | A read-only public demo without an account                                           | Proposed                              |
| [0031](0031-error-monitoring.md)                      | Errors go to Sentry, without customers' data                                         | Proposed                              |

## Template

```markdown
# ADR NNNN: Title

- **Status:** Proposed | Accepted | Superseded by NNNN
- **Date:** YYYY-MM-DD

## Context

## Decision

## Alternatives considered

## Consequences
```

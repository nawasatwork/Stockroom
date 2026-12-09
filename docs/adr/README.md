# Architecture decision records

Why each significant decision was made. Format and rules: [ADR 0001](0001-record-architecture-decisions.md).

| #                                             | Decision                                                               | Status                                |
| --------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------- |
| [0001](0001-record-architecture-decisions.md) | Record architecture decisions                                          | Accepted                              |
| [0002](0002-monorepo-with-pnpm-workspaces.md) | Monorepo with pnpm workspaces                                          | Accepted                              |
| [0003](0003-mongodb-replica-set.md)           | MongoDB, always run as a replica set                                   | Accepted                              |
| [0004](0004-error-response-format.md)         | Error responses use RFC 9457 Problem Details                           | Accepted                              |
| [0005](0005-free-tier-deployment-topology.md) | Free-tier deployment with a same-origin API proxy                      | Accepted; API host superseded by 0008 |
| [0006](0006-typescript-toolchain.md)          | TypeScript toolchain: Node runs `.ts` directly, `tsc` only type-checks | Accepted                              |
| [0007](0007-hosted-redis.md)                  | Upstash for hosted Redis until M4                                      | Accepted                              |
| [0008](0008-api-on-vercel-functions.md)       | Run the API as a Vercel Function                                       | Accepted                              |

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

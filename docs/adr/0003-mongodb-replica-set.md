# ADR 0003: MongoDB, always run as a replica set

- **Status:** Accepted
- **Date:** 2026-12-05

## Context

Stockroom handles money and stock. Several operations must change more than one document all-or-nothing. For example, creating an order, reserving stock for each line and writing an outbox event (M2–M4). If the process crashes halfway, the data must not be left half-changed.

MongoDB supports multi-document **transactions** only on a replica set (or a sharded cluster), not on a single standalone server. A replica set is a group of MongoDB servers that keep copies of the same data; transactions depend on the replication log (the oplog) that a replica set keeps.

## Decision

- Use **MongoDB with Mongoose**, run as a replica set in every environment:
  - **Local:** a single-node replica set in Docker (one server that is the whole set). Connections use `directConnection=true`, because the server announces its own hostname to the replica set and that name is not resolvable from the host machine.
  - **Tests:** `mongodb-memory-server` in replica-set mode, so tests exercise real transactions.
  - **Production:** MongoDB Atlas free tier (M0), which is a replica set.
- Use transactions only where atomicity across documents is actually needed. A single-document atomic update (for example a conditional `$inc` on stock) is preferred when it is enough, because it is cheaper and simpler.

## Alternatives considered

- **PostgreSQL.** Honestly a very good fit for orders and money: relational integrity, mature transactions, `CHECK` constraints. Not chosen because this project targets MERN roles and demonstrating MongoDB done correctly (transactions, indexes, atomic updates) is the point. The ADRs for M2 and M3 explain how correctness is achieved without relational constraints.
- **Standalone MongoDB locally, replica set only in production.** Transaction code would fail locally or be skipped in tests, so the most important code paths would be untested. Rejected.

## Consequences

- Local setup needs a one-time replica-set initialisation, done automatically by the Docker Compose setup.
- Tests are slower to start (a replica set takes a few seconds to elect a primary), so the test harness starts it once per test run, not per test.
- Atlas free tier limits (512 MB storage, shared CPU) are fine for a demo but are written down in the deployment docs.

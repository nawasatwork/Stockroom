# ADR 0023: Business events are written with the change they describe

- **Status:** Accepted (2026-12-15)
- **Date:** 2026-12-15
- **Builds on:** [ADR 0022](0022-background-jobs.md)

## Context

When an order is paid, three things should follow: the customer's email, the shop's outgoing webhooks, and the live order feed. Doing them in the request after the commit has the classic dual-write problem. If the process dies in between, the order is paid and nobody hears of it. Doing them before the commit is worse: the world hears of an order that then rolls back.

## Decision

1. **An `events` collection, tenant-scoped, is the outbox.** Order changes insert an event (`order.created`, `order.paid`, `order.fulfilled`, `order.cancelled`, `order.refunded`) in the same transaction. Imports add `import.completed`.
2. **The event stores a snapshot** of what a webhook sends: a version number, ids, totals and status at that moment. A delivery retried ten hours later still describes the event as it happened. It holds no order token and no customer details beyond what the shop's staff already see.
3. **One `event.dispatch` job is written with it** (ADR 0022). It creates the follow-up jobs: one per matching webhook endpoint and one for the customer's email.
4. **Follow-ups are created once.** Each has a key from the event and its target (`webhook:<eventId>:<endpointId>`) under a unique index, so running the dispatch twice creates nothing new.
5. Events are deleted after 30 days.

## Alternatives considered

- **MongoDB change streams as the source.** No extra write, but something must be listening all the time, and a stream reports changed fields, not business meaning.
- **Publish straight to the queue after the commit.** This is the dual write described above.
- **Reuse the audit log.** It has another purpose (who did what), another audience and a longer life. One record serving both would serve neither.

## Consequences

- An order change costs two more inserts in its transaction.
- **Events have no strict order.** Their ids come from before the commit, so a later id can become visible first. Receivers get the event's time and must not rely on arrival order, as with Stripe (ADR 0020). The live feed allows for it (ADR 0025).

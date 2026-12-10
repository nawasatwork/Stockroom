# ADR 0017: Orders follow one explicit state machine

- **Status:** Accepted (2026-12-11)
- **Date:** 2026-12-10

## Context

An order's status decides what happens to stock (ADR 0016) and, from M3, to money. Status changes come from staff in the dashboard, from expired holds, and later from Stripe webhooks, possibly at the same moment. Without one set of rules, a cancelled order could be marked paid, or two requests could both "fulfil" an order and both move stock.

## Decision

1. **Five states and an explicit table of allowed transitions:**

   | From      | To        | Who (M2)                           | Stock (ADR 0016)     |
   | --------- | --------- | ---------------------------------- | -------------------- |
   | pending   | paid      | members (M3: the Stripe webhook)   | reserved → sold      |
   | pending   | cancelled | owner, admin; or the hold expiring | reservation released |
   | paid      | fulfilled | members                            | none                 |
   | paid      | refunded  | owner, admin (M3: through Stripe)  | back on hand         |
   | fulfilled | refunded  | owner, admin (M3: through Stripe)  | none                 |

   `cancelled` and `refunded` are final. Everything else (for example `cancelled → paid`, `fulfilled → pending`) is `409 INVALID_TRANSITION`.

2. **The table lives in `packages/shared`**, so the dashboard shows only the buttons that are allowed, and the API enforces the same table.
3. **A transition is a conditional update inside a transaction:** `findOneAndUpdate({ orgId, _id, status: from }, { $set: { status: to }, $push: { history } })`, then the stock changes and ledger entries. If the order is no longer in `from` (someone else changed it first), nothing matches and the request gets `INVALID_TRANSITION` with the current status. Two simultaneous transitions from the same state can't both succeed, which matters most for "expire" racing "pay".
4. **Every transition is recorded** in the order's `history` (from, to, when, who or `system`, reason) and in the audit log.

## Alternatives considered

- **Status as a free field that handlers set.** Each handler re-implements the rules; this is how impossible states happen.
- **A state-machine library (XState and similar).** Powerful for complex flows; five states and five transitions fit in a table and a test.
- **Optimistic locking with a version number.** Works, but the status itself is the natural condition, and it gives a clearer error.

## Consequences

- M3 adds Stripe as another actor on the same transitions instead of new paths. A payment that arrives for an order already cancelled by expiry is rejected by the table; M3's webhook design must decide what to do then (refund, or re-reserve if stock allows).
- Partial fulfilment and partial refunds don't fit five states; if they come, they get their own decision.

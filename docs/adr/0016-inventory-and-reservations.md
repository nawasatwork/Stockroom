# ADR 0016: Inventory with reservations, and no overselling

- **Status:** Accepted (2026-12-11)
- **Date:** 2026-12-10

## Context

Two customers check out the last unit at the same moment. The naive code reads "1 in stock" in both requests, both pass the check, both subtract, and the shop has sold two items it doesn't have. Orders also have several lines: either every line gets its stock or none does.

Orders are not paid at once. Stock has to be held for a pending order (so it isn't sold twice while the customer pays) and released if they never pay. Production has no always-on worker (ADR 0008), so there is nothing running in the background to release it.

## Decision

1. **Each variant has `onHand` and `reserved`.** `onHand` is what is physically in the shop; `reserved` is held by pending orders. Available is `onHand - reserved`, and the invariant is `0 ≤ reserved ≤ onHand`.
2. **Reserving is a conditional atomic update**, never read-then-write:
   `updateOne({ orgId, _id, $expr: { $gte: [{ $subtract: ['$onHand', '$reserved'] }, qty] } }, { $inc: { reserved: qty } })`.
   MongoDB evaluates the condition and applies the increment as one operation on the document. If it matched nothing, there wasn't enough stock.
3. **All lines of an order, the order itself, its order number and the ledger entries are written in one transaction** (the replica set from ADR 0003). If any line has too little stock, the transaction aborts and nothing is reserved; the answer is `409 OUT_OF_STOCK` listing the SKUs that ran short. Lines are reserved in a fixed order (by variant id) so two multi-line orders take their locks in the same order. Two transactions updating the same variant get a write conflict; Mongoose's `connection.transaction()` retries it, and the retry re-evaluates the condition against the committed stock.
4. **Stock changes by order status** (ADR 0017):
   - placed (pending): `reserved += q`
   - paid: `onHand -= q`, `reserved -= q` (the goods are now sold)
   - cancelled or expired while pending: `reserved -= q`
   - refunded or cancelled after payment, not yet fulfilled: `onHand += q` (back on the shelf)
   - refunded after fulfilment: no change (the goods left; a restock is a separate adjustment)
     Each change writes `stockMovements` entries in the same transaction.
5. **Holds expire.** A pending order has `holdUntil`: 30 minutes for a public checkout (Stripe Checkout's shortest session in M3; 40 minutes from M3, see [ADR 0021](0021-payment-timing-and-refunds.md)), 7 days for a staff order. **Releasing expired holds happens on demand:**
   - before reserving, the checkout releases expired pending orders that hold any of the variants it wants;
   - reading an order or the order list releases expired holds in that shop first;
   - a scheduled job (Vercel Cron daily, or Vercel Schedules every 15 minutes) sweeps every shop as a backstop. _Chosen in M2 PR 9 (2026-12-12): Vercel Schedules (beta) every 15 minutes, calling `GET /api/cron/maintenance` with `CRON_SECRET` (DEPLOYMENT.md)._
     Releasing is the same conditional transition as a cancel (`pending → cancelled`, reason `expired`), so a release racing a payment or another release can only succeed once.
6. **Manual stock adjustments** change `onHand` by a delta with a note, and are refused if they would take `onHand` below `reserved` (you can't remove stock that is promised to a pending order).
7. **The concurrency test**: 50 checkouts start at once for a variant with 1 unit. Exactly one succeeds, 49 get `OUT_OF_STOCK`, `reserved` is 1, and the ledger adds up to the variant's numbers. A second test does the same with multi-line orders that overlap.

## Alternatives considered

- **Read, check, then write** (even inside a transaction). Snapshot isolation lets two transactions read the same stock; it only stays correct because both write the same document and conflict. The conditional update makes the check itself atomic and doesn't depend on that subtlety.
- **Decrement `onHand` at checkout, add back on expiry.** One number instead of two, but "how many are physically here?" is lost while orders are pending, and the dashboard needs it.
- **A separate reservations collection** summed on every read. Flexible, but every availability read becomes an aggregation; the counters on the variant are cheaper and the ledger keeps the history.
- **A background worker that expires holds on time.** Not available on the free serverless setup (ADR 0008); on-demand release gives the same result where it matters, at the moment someone wants the stock.
- **Redis locks around checkout.** A second system that must agree with the database; MongoDB's atomic update is the single source of truth.

## Consequences

- Availability shown on the public page can be briefly low (a hold expired but nobody has looked since). It corrects itself on the next checkout or order read.
- Every order placement is a multi-document transaction, slower than a single update, and hot items cause retries. Acceptable for small shops; the concurrency test shows how it behaves.
- The ledger grows with every order. It is small per entry and indexed by shop and variant.

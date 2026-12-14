# ADR 0021: Payment timing, late payments and refunds

- **Status:** Accepted (2026-12-13)
- **Date:** 2026-12-13

## Context

A checkout order holds its stock for a limited time (ADR 0016), and payment happens somewhere else, on the provider's page, reported later by webhook (ADR 0020). Three timing questions follow:

- How long must the hold last so that a customer who pays in time is never told their stock was released?
- What happens when a payment arrives anyway after the order was cancelled? ADR 0017 makes `cancelled` final, and the stock may already be sold to someone else.
- A refund is a request to the provider that can take time or fail. When does the order count as refunded, and what if staff click twice?

## Decision

1. **The payment window closes before the hold does.** The Checkout Session expires after **30 minutes** (Stripe's shortest). The order's hold becomes **40 minutes** (`HOLD_MINUTES.checkout`, up from 30). The 10 minutes in between cover a webhook that arrives late.
2. **Card payments only,** so a payment can't succeed days after the hold, as bank debits do.
3. **An expired session cancels the order straight away** (`checkout.session.expired` → `pending → cancelled`, reason `payment_expired`), freeing stock 10 minutes before the hold would. The hold release (on demand, plus the 15-minute schedule) stays as the backstop.
4. **A late payment is refunded automatically, never re-reserved.** If a verified payment arrives for an order that is no longer pending, the API refunds it in full with the key `late-refund:<sessionId>`. The order stays cancelled with `payment.status = 'late_refunded'`, and the case is audited and logged as a warning. Re-reserving was rejected: the stock may be gone, and reopening a final state breaks ADR 0017 for a case that should be rare.
5. **Cancelling a pending checkout order expires its session first,** so the customer can't pay for a cancelled order. If the provider reports the session already completed, the cancel is refused with `409 PAYMENT_IN_PROGRESS`, and the webhook will mark the order paid.
6. **Refunds:**
   - **One at a time:** a conditional update moves `payment.status` from `paid` to `refund_pending` before calling the provider. A concurrent click gets `409 REFUND_IN_PROGRESS`.
   - **Never twice:** the provider call uses the key `refund:<orderId>:<attempt>`.
   - **Refunded only when confirmed:** the order changes `→ refunded` (and stock goes back, ADR 0017) only when the provider reports the refund `succeeded`, in the response or in a later refund event.
   - **Failures are visible:** `failed` or `canceled` sets `refund_failed`, the order stays paid, and staff can retry with the next attempt number.
   - **Stuck refunds:** the scheduled maintenance run (ADR 0016's 15-minute schedule) re-checks orders left in `refund_pending` for more than 15 minutes.
7. **Full refunds only** in the core of M3. Partial refunds are a stretch goal and would need their own decision (the order's status, the rounding rule ADR 0015 deferred, and stock).

## Alternatives considered

- **Hold exactly as long as the session.** A webhook delayed by seconds would find the order cancelled, and a paying customer would be refunded. The margin costs only 10 minutes of held stock.
- **Re-reserve stock for a late payment, if available.** The customer would sometimes get their order, but it means a `cancelled → paid` transition, a second path for reserving stock, and an outcome that depends on luck. Refunding is predictable, and the customer sees what happened on the order page.
- **Mark refunded as soon as the refund is requested.** Simpler, but stock would come back and the books would say "refunded" for a refund that may fail.
- **Let staff refund in the Stripe dashboard.** Then Stockroom learns about it only through `charge.refunded`. The supported path is the button in Stockroom, which enforces roles and auditing. (Built in M3 PR 4: such refunds carry none of our metadata and are acknowledged without changing the order; see the design note.)

## Consequences

- Checkout stock is held up to 10 minutes longer than in M2, unless the session's expiry event releases it first.
- A customer who pays too late gets their money back automatically and an order page that says why. No support work is needed.
- An order's money state lives in `payment.status` next to the order's status. The dashboard shows both, so "paid, refund pending" and "paid, refund failed" are visible.

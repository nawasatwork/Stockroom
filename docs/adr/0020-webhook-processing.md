# ADR 0020: Payment webhooks: verified on the raw body, processed once, reconciled from current state

- **Status:** Accepted (2026-12-13)
- **Date:** 2026-12-13

## Context

Payment results reach us as webhooks, and Stripe is explicit about the weak spots:

- **Anyone can POST to the URL.** Only the signature in `Stripe-Signature`, computed over the exact request bytes, proves an event is real.
- **Events can be delivered more than once,** for example when our answer is slow or lost and Stripe retries.
- **Events can arrive in any order:** an older event can arrive after a newer one.

Marking an order paid moves stock (ADR 0016), so processing an event twice, or processing a stale one, would corrupt the shop's stock and books.

## Decision

1. **Verify on the raw body.** The webhook route is mounted before `express.json`, with `express.raw` capped at 256 kB, and calls the SDK's `constructEvent` with the endpoint secret and Stripe's default 5-minute tolerance. A missing, invalid or stale signature returns `400` and is logged without the body.
2. **Treat an event as a notification, not as the truth.** After verifying, the handler **fetches the current object** (the Checkout Session, or the Refund) from the provider and decides from that. Order changes only move forward through the ADR 0017 state machine, so a stale event finds nothing to do.
3. **Process each event once.** `paymentEvents` has a unique index on `(orgId, provider, eventId)`. The handler inserts the event record and applies the order change **in the same MongoDB transaction**:
   - The insert fails with a duplicate key → the event was already processed → `200`, nothing else.
   - The transaction fails for any other reason → both roll back → `500` → the provider retries, and the retry processes it from scratch.
   - Two deliveries running at the same moment: one commits, the other fails on the unique index (or on the order's conditional update) and answers `200`.
4. **Side effects outside the database are idempotent by key.** When handling an event needs a provider call (refunding a late payment), the call uses a key derived from the event's object (`late-refund:<sessionId>`), so a retry repeats the call harmlessly.
5. **Tenant from signed metadata.** Sessions carry `{ orgId, orderId }` in metadata. The handler looks up the order with `withTenant(orgId)` by `payment.sessionId` and checks that the ids agree. An event without our metadata is acknowledged and logged. **Only `200`, `400` and `500`** are ever returned, so an event we don't recognise doesn't trigger retries or get the endpoint disabled.
6. **Event records expire after 30 days** (TTL index), well past Stripe's longest retry window of 3 days.

## Alternatives considered

- **Use the payload inside the event.** Simpler, but a stale payload arriving late would move the order backwards, or need a hand-written ordering rule for each event type. Fetching costs one API call per event, which is nothing at this volume.
- **Order events by their `created` timestamp.** Timestamps have one-second resolution and only order events of one object. Reconciling from current state doesn't care about order at all.
- **A queue between the webhook and the processing.** It is the right shape at scale and arrives with M4's queue. Today, processing takes a few database writes and fits comfortably in the request.
- **Deduplicate in Redis.** Redis is not part of the transaction, so a crash between "seen" and "applied" would lose the event. The record must commit together with its effect.

## Consequences

- Duplicate and out-of-order delivery are covered by tests that replay real event shapes, including two deliveries racing.
- Each event costs one provider API call. If volume ever made that matter, a fetch could be skipped for events whose payload is final.
- The simulated provider (ADR 0019) feeds the same `processPaymentEvent`, so it is protected by the same rules and tests.

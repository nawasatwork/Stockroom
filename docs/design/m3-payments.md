# M3 design note: Payments

- **Status:** Accepted (2026-12-13)
- **Date:** 2026-12-13
- **Related ADRs:** [0019 payment providers](../adr/0019-payment-providers.md), [0020 webhook processing](../adr/0020-webhook-processing.md), [0021 payment timing and refunds](../adr/0021-payment-timing-and-refunds.md); builds on [0016 reservations](../adr/0016-inventory-and-reservations.md) and [0017 order state machine](../adr/0017-order-state-machine.md)

## Goal

A customer who checks out on a shop's public page pays online, and the order becomes paid without anyone touching it. Staff refund those orders from the dashboard, and the money really goes back. M3 is done when:

1. Checkout sends the customer to a payment page. A successful payment marks the order paid through the M2 state machine, and stock moves from reserved to sold.
2. Payment results arrive as **webhooks**. Each one is verified against the raw request body, processed **once** however often it is delivered, and **in any order** without leaving the order in a wrong state. Tests replay duplicate and out-of-order events.
3. Owners and admins issue **full refunds**. The order becomes refunded only when the provider confirms the refund, and a failed refund is visible.
4. A payment that arrives too late (after the order's hold was released) is refunded automatically, not lost and not double-sold.
5. The live demo takes payments end to end, at any time, with no real money (see "Two providers" below).
6. Everything is tenant-scoped, audited, deployed, documented and covered by Playwright.

Partial refunds are a stretch goal: in, if the rest lands with time to spare; otherwise a recorded follow-up.

## Out of scope

- Live mode and real money. Stockroom accepts only **test** keys (ADR 0019).
- Stripe Connect (each shop with its own Stripe account and payouts). All shops share one platform account. A real multi-shop product needs Connect, and the ADR records that.
- Payment methods other than cards. Card payments finish while the customer is on the page; bank debits finish days later and would outlive the order's hold (ADR 0021).
- Taxes, shipping, discounts, receipts and invoices. Emails to customers wait for M4's queue.
- Paying for staff orders online. Staff orders are still marked paid by hand (bank transfer, cash).

## What we found before designing (verified 2026-12-13)

- **Stripe does not support accounts registered in Pakistan.** The project still integrates Stripe for real, in test mode, through Stripe's anonymous **sandbox**: `stripe sandbox create` needs no account and no login and returns test keys. **The sandbox expires after 7 days.** It works for development, for a recorded demo and for a dated preview deployment, but it cannot back an always-on demo.
- So the **always-on demo uses a simulated provider** (ADR 0019). It follows the same interface, produces the same events and goes through the same processing as Stripe. The shop page labels it clearly as a demo.
- **Checkout Sessions** expire between 30 minutes and 24 hours after creation (`expires_at`). Events: `checkout.session.completed` (check `payment_status`: `paid`, `unpaid` or `no_payment_required`), `checkout.session.expired`, and `checkout.session.async_payment_succeeded`/`_failed` for delayed methods.
- **Webhooks** are signed in the `Stripe-Signature` header over the **raw** body, with a 5-minute timestamp tolerance by default. Stripe documents that events can be **delivered more than once** and **not in order**, and recommends fetching the current object from the API rather than trusting the event's copy. Sandboxes retry failed deliveries 3 times over a few hours; live mode retries for up to 3 days.
- **Idempotency keys** on API requests are kept for 24 hours. Repeating a request with the same key returns the first result.
- **Refunds** have their own status (`pending`, `succeeded`, `failed`, `canceled`, `requires_action`) and their own events (`refund.created`, `refund.updated`, `refund.failed`, plus `charge.refunded`).
- **Minimum charges** (Stripe's currencies page): USD, EUR, INR, SGD, AUD and CAD 0.50; GBP 0.30; AED 2.00; JPY 50. **PKR and KWD are not in that table.** For them Stripe's reply when the session is created is the only check, and the error is shown plainly. Stripe also says the minimum depends on the account's settlement currency, so the table is a first check, not the last word.
- **`stripe` on npm**: 23.3.0, supports Node 20 and later, and pins the Stripe API version it was built for. Approved as a dependency for M3. Its `webhooks.generateTestHeaderString` signs test payloads offline, so tests need no network.
- **`stripe-mock`** (Stripe's official mock server) is stateless and sends no webhooks, so it can't test the flow that matters here. Not used.

## How a checkout payment works

```text
Customer           Web (shop)             API                         Provider
   | place order  ->  POST /checkout  ->  placeOrder (hold 40 min)
   |                                      createCheckout(order) -----> session (expires in 30 min)
   |              <-  { token, order, payment: { url } }
   | ---------------- redirect to payment page ----------------------> pays
   | <--------------- redirect back to /shop/:slug/order/return ------
   |                                      POST webhook  <------------ checkout.session.completed
   |                                      verify, fetch session, pending -> paid (once)
   | order page polls and shows "Paid"
```

1. **Place the order first, then open the payment session.** `POST /api/shop/:slug/checkout` runs M2's `placeOrder` exactly as now, so the no-oversell guarantee is unchanged. The API then asks the provider for a session: line items come from the order's snapshot (names, unit prices in minor units, quantities), with the customer's email filled in, card only, `expires_at` 30 minutes out, metadata `{ orgId, orderId }` and an idempotency key `checkout:<orderId>`. The order stores `payment: { provider, sessionId, status: 'open', url, expiresAt }`.
2. **If the provider refuses or is down,** the order is cancelled at once (system, reason `payment_unavailable`), its stock is released, and the customer gets `502 PAYMENT_PROVIDER_ERROR`, or `422 AMOUNT_BELOW_MINIMUM` when the total is under the minimum for a currency we know. No pending order is left behind waiting for a payment that can't happen.
3. **The customer returns** to `/shop/:slug/order/return`, which carries no secret. The private order token never goes to the provider (it would end up in their logs). Before redirecting, the cart page keeps the token in the browser's `localStorage` for that shop. The return page reads it back and opens the usual `order#token=…` page. In another browser it explains that the order link from checkout is needed.
4. **The order page** shows "Continue to payment" while the session is open, "Paid" once the webhook has arrived (it already refreshes every minute, and every 3 seconds for the first minute after returning), and "Payment window closed" after the session expires.

## Webhooks (ADR 0020)

- **Route:** `POST /api/payments/stripe/webhook`, mounted **before** `express.json` with `express.raw({ type: 'application/json', limit: '256kb' })`, so the signature is checked on the exact bytes Stripe signed. It carries no cookies and no `Origin`, so the CSRF middleware lets it through by design (ADR 0010), and its `Content-Type` is JSON, so `requireJsonBody` does too.
- **Verify, then handle the event as a notification.** A bad or stale signature returns `400` and is logged. A good event is not trusted for state: the handler **fetches the current Checkout Session or Refund** from the provider and works from that. A stale or out-of-order event then becomes a no-op instead of a step backwards.
- **Once only.** A `paymentEvents` collection stores `{ orgId, provider, eventId, type, objectId, result, receivedAt }` with a unique index on `(orgId, provider, eventId)` and a 30-day TTL. The event record and the order change are written **in the same transaction**. If the transaction fails, both roll back and the retry processes the event again. If the event was already recorded, the handler answers `200` and does nothing.
- **Which shop.** `orgId` comes from the session's metadata, which we set and Stripe signs. Lookups go through `withTenant(orgId)` on the index `(orgId, payment.sessionId)`, so the M1 tenant rules hold here too. An event without our metadata (something else on the same Stripe account) is acknowledged with `200` and logged.
- **Answers:** `200` when processed or already processed, `400` for a bad signature, `500` for our own failure (Stripe retries). No other status, so Stripe never disables the endpoint over an order we simply don't know.

| Event (after fetching the object)                   | Action                                                                                                      |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `checkout.session.completed`, session `paid`        | `pending → paid`; if the order is no longer pending: late payment, refunded (ADR 0021)                      |
| `checkout.session.completed`, `unpaid`              | recorded, no change (cards don't do this; delayed methods are off)                                          |
| `checkout.session.expired`                          | `pending → cancelled` (reason `payment_expired`); releases stock before the hold's backstop                 |
| `refund.created`, `refund.updated`, `refund.failed` | reconcile the refund from the fetched Refund: `succeeded` → `refunded`; `failed`/`canceled` → refund failed |
| anything else                                       | recorded as `ignored`                                                                                       |

## Refunds (ADR 0021)

- **Who:** owner and admin, as in ADR 0017. Through the existing transition endpoint: asking for `refunded` on a checkout order that was paid online starts a provider refund instead of changing the status directly. Staff orders, and checkout orders marked paid by hand while payments were off, keep the M2 behaviour (refunded outside Stockroom).
- **One refund at a time:** a conditional update moves `payment.status` from `paid` to `refund_pending` before calling the provider. A second click gets `409 REFUND_IN_PROGRESS`. The provider call uses the idempotency key `refund:<orderId>:<attempt>`, so a retried request never refunds twice.
- **The order becomes refunded when the provider says `succeeded`,** either in the response (usual for cards) or later in a refund event. Only then does stock go back on hand (ADR 0017). A failed refund sets `payment.status` to `refund_failed`, keeps the order paid, and the dashboard shows it with a Retry button (next attempt number).
- **Stuck refunds:** if the API dies between the provider call and saving the result, or the provider doesn't answer, the scheduled maintenance run (every 15 minutes) asks again about refunds pending for 15 minutes and finishes the job.

## Two providers (ADR 0019)

A `PaymentProvider` interface, chosen once at start-up from the environment:

```ts
interface PaymentProvider {
  readonly name: 'stripe' | 'simulated';
  createCheckout(input: CheckoutInput): Promise<CheckoutSession>; // idempotent by key
  getCheckout(sessionId: string): Promise<CheckoutSession>;
  expireCheckout(sessionId: string): Promise<CheckoutSession>;
  refund(input: RefundInput): Promise<Refund>; // idempotent by key
  getRefund(ref: RefundRef): Promise<Refund>;
}
```

- **Stripe** wraps the `stripe` SDK (test keys only). Its webhook route turns a verified Stripe event into our own `PaymentEvent` shape and passes it to `processPaymentEvent`.
- **Simulated** keeps its sessions and refunds in a tenant-scoped `simulatedPayments` collection. Its payment page in the web app (`/shop/:slug/pay/:sessionId`, "Demo payment: no real money") offers **Pay**, **Decline** (the session stays open, as with a declined card) and **Cancel**. Each action changes the simulated session, then hands an event to the **same** `processPaymentEvent`. **Every event is delivered twice,** so the live demo exercises duplicate handling all the time. The session id is a random 128-bit value; the routes are rate-limited like checkout.
- **Settings:** `PAYMENTS_PROVIDER` = unset/`off` | `simulated` | `stripe`. `stripe` needs `STRIPE_SECRET_KEY` (`sk_test_…`, or a restricted `rk_test_…` or sandbox `rkcs_test_…`; **live keys are refused**) and `STRIPE_WEBHOOK_SECRET` (`whsec_…`). As with images and the schedule, a bad value never stops the API. Payments become `misconfigured`, checkout keeps working with M2's "awaiting payment", and `/api/ready` reports `features.payments`. Keys live only in Vercel's settings and git-ignored local files.
- **Production:** `simulated`, so the demo always works. Stripe runs locally and in a dated preview deployment while a sandbox is alive, and a recorded walkthrough shows a real Stripe test payment.

## Data model changes

- **`orders`** gains `payment` (checkout orders only, when payments are on): `{ provider, sessionId, url, expiresAt, status: 'open' | 'paid' | 'expired' | 'refund_pending' | 'refunded' | 'refund_failed' | 'late_refunded', paymentId, refundId, refundAttempt }`, plus an index `(orgId, payment.sessionId)`.
- **`paymentEvents`** (new, tenant-scoped, TTL 30 days): see Webhooks.
- **`simulatedPayments`** (new, tenant-scoped, TTL 30 days): the simulated provider's sessions and refunds.
- **Shared:** `HOLD_MINUTES.checkout` goes from 30 to **40** (ADR 0021). New problem codes: `PAYMENT_PROVIDER_ERROR` (502), `AMOUNT_BELOW_MINIMUM` (422), `REFUND_IN_PROGRESS` (409), `PAYMENT_IN_PROGRESS` (409, see cancelling below). The shop response gains `payments: { provider } | null`, and the order DTOs gain a payment summary (no session ids for customers).

## Cancelling a pending checkout order

Staff can still cancel a pending checkout order (ADR 0017). With a payment session open, the API first **expires the session** at the provider, so the customer can no longer pay, and then cancels. If the provider says the session already completed, the payment is in flight: the cancel is refused with `409 PAYMENT_IN_PROGRESS`, and the webhook will mark the order paid within moments.

## Testing

- **Unit and integration (Vitest, `mongodb-memory-server` replica set):**
  - `processPaymentEvent` through a fake provider. Covers: duplicates processed once; out-of-order delivery (`expired` before or after `completed`, `refund.updated` before `refund.created`); concurrent deliveries of the same event (exactly one applies it); a late payment refunded once even when its event is replayed; an unknown org or order acknowledged.
  - **Stripe adapter:** the real SDK with a stub HTTP client (the SDK supports a custom `fetch`) returning recorded responses, checking the requests (idempotency keys, amounts, metadata, `expires_at`).
  - **Webhook route:** signatures made with `stripe.webhooks.generateTestHeaderString`: valid, tampered body, wrong secret, expired timestamp, already parsed body.
  - **Refunds:** two simultaneous refund clicks → one provider call; failed refund → Retry; the stuck-refund pass in maintenance.
- **End to end (Playwright):** the simulated provider: checkout → demo payment page → Pay → order shows Paid; Decline; staff refund from the dashboard → the order page shows Refunded.
- **By hand, while a sandbox lives:** `stripe listen --forward-to localhost:3000/api/payments/stripe/webhook` with a real test card, written up in DEPLOYMENT.md ("Stripe, locally").

## Plan (one PR each)

1. **This note and ADRs 0019 to 0021.**
2. **Payment core:** provider interface, settings, `payment` on orders, `paymentEvents`, `processPaymentEvent`, the simulated provider and its API, checkout opening a session. Tests for idempotency and ordering.
3. **Stripe adapter and webhook route:** raw body, signatures, the adapter with stubbed HTTP, local test against a sandbox.
4. **Refunds and the web:** refund flow and stuck-refund pass; the demo payment page, the return page, payment states on the order and dashboard pages; Playwright.
5. **Deploy and close M3:** environment, a check that the raw body survives Vercel's Node runtime, docs, blog notes.

## Decisions made while building

**PR 2 (payment core):**

- **A confirmed payment pays an order whose hold time has passed, if nothing has released it yet.** Its stock is still reserved, and the money is real. Staff still can't mark such an order paid (ADR 0016).
- **A session the provider doesn't know for this shop** (another shop's, or a bogus id) is recorded as `unknown_order` and answered as processed. Retrying can't make it known, and a retry storm helps nobody.
- **When the order changes between deciding and applying** (an expiry releases it while its payment is being processed), nothing is recorded, and processing decides again from the new state, up to 3 times. So a payment racing an expiry ends as either "paid" or "late, refunded", never lost.
- **Any cancel of an order with an open payment page marks the page expired** in the same transaction: staff cancel, hold release, or the page's own expiry.
- **New code `PAYMENT_WINDOW_CLOSED`** (409) for paying on a closed demo page. `REFUND_IN_PROGRESS` comes with refunds in PR 4.
- **`PAYMENTS_PROVIDER` accepts only `off` and `simulated`** until the Stripe adapter exists. Production stays off until the web pages ship in PR 4, so the live checkout never opens a page the dashboard can't show yet.

**PR 3 (Stripe adapter and webhook):**

- **Sandbox keys look different.** `stripe sandbox create` returns restricted keys starting `rkcs_test_`, so the settings accept `sk_`, `rk_` and `rkcs_` test keys. A live key is still refused.
- **An idempotency key must come with the same parameters.** Stripe compares a retried request with the first one, and refuses a different one with `idempotency_error`. The first version computed `expires_at` from the clock, so a retry a second later sent a different value and failed. The unit tests passed (their expiry was far in the future); the sandbox caught it. `expires_at` now comes only from the order (its payment deadline plus 60 seconds of slack, because Stripe wants at least 30 minutes from its own clock), and the fake Stripe in the tests refuses changed parameters the way Stripe does, with a test that fails on the old code.
- **Adaptive Pricing is turned off for our sessions.** A USD order opened from Pakistan was shown in PKR: Stripe offers local currencies when the account has it on, which is the default. The amount and currency paid would no longer be the order's, so sessions set `adaptive_pricing: { enabled: false }`.
- **PKR and KWD are refused by Stripe** when the session is created ("invalid currency" for KWD; no card method for PKR on this account), while USD and JPY work. Nothing new was needed: the provider's refusal already cancels the order, releases the stock and answers `502 PAYMENT_PROVIDER_ERROR`.
- **Stripe's page can offer more than cards.** With only `card` allowed, the page still listed Link's bank and Klarna options. A delayed method completes the session unpaid: that is `no_change`, and the order is paid on `checkout.session.async_payment_succeeded`, when the session says the money arrived (tested). If that comes after the hold ran out, it is a late payment and refunded (ADR 0021).
- **The JSON parser skips the webhook path** rather than the webhook being mounted before it, so the order of the middleware stays as it was, and the raw body reaches `constructEvent` untouched. A body that arrives already parsed (not a `Buffer`) is refused as `SIGNATURE_INVALID`, never re-serialised.
- **A failed signature** is `400 SIGNATURE_INVALID` (new problem code) and logged as a warning with the reason, without the body.
- **Checked against a real sandbox** (2026-12-13), with `stripe listen` forwarding: the smoke script (create, the same create again, fetch, expire twice) in USD and JPY; a 4242 test card payment that turned the order paid through the signed webhook; and sessions left unpaid that Stripe closed after their 30 minutes, which cancelled their orders and released the stock straight away.
- **The check on Vercel's raw body moves to PR 5,** which deploys the Stripe setting to a dated preview anyway.

**PR 4 (refunds and the web pages):**

- **A refund event finds its order through the refund's metadata** (`orderId`, which we attach when asking), not by the refund's id on the order. Stripe can send `refund.created` before our request has saved that id; looking it up by metadata still finds the order, and the id is attached then. So no index on `payment.refundId` was needed.
- **`refund.created`, `refund.updated` and `refund.failed` all mean "look at this refund"**: the refund is fetched again and decided on. `charge.refunded` isn't subscribed to: the refund events carry the same news with our metadata on them.
- **Refunds made in Stripe's dashboard aren't reconciled.** They carry none of our metadata, so their events are acknowledged as `not_ours`. ADR 0021 had expected to handle them through `charge.refunded`; the supported path stays the button in Stockroom, which checks roles and audits.
- **When the provider doesn't answer a refund request,** the refund stays `refund_pending` (it may exist) and the API answers `502` saying so. The scheduled pass asks again after 15 minutes with the **same** key, which returns the existing refund or makes the first. Only a refusal (`rejected`) marks it failed at once. Stripe keeps idempotency keys for 24 hours, far longer than the pass needs.
- **Who a refund is credited to:** confirmed in the provider's answer, the history shows the member who asked; confirmed later (event or scheduled pass), it shows the system, with the reason "Refund confirmed". Both are audited: `payment.refund_requested` (with the attempt), `payment.refund_failed`.
- **The simulated provider's refunds always succeed at once,** like most card refunds. Pending and failed refunds are covered with Stripe's fake in the tests, not on the demo.
- **The checkout token is kept in `localStorage` for a day,** per shop, then forgotten. The return page follows a stored value only to a path inside the app.
- **The staff page hides "Mark paid"** for orders paid online and offers no refund button while one is on its way; it re-reads the order every 5 seconds until the refund settles.
- **Playwright runs with `PAYMENTS_PROVIDER=simulated`,** as production will from PR 5. The M2 "Mark paid" path for checkout orders is still covered by the API tests (payments off), and staff orders keep it in the browser tests.

**PR 5 (deploy):**

- **Production runs `PAYMENTS_PROVIDER=simulated`** since 2026-12-15.
- **The raw body survives Vercel.** Checked on a preview with events we signed ourselves, rather than with a sandbox's: the question is whether the bytes arrive unchanged, and a made-up secret answers it without putting any Stripe key in Vercel. Re-serialised JSON with the same signature was refused, so the check can fail. Results in [DEPLOYMENT.md](../DEPLOYMENT.md).

## Risks

- **Vercel and raw bodies.** The webhook needs the untouched request bytes. Our function hands Node's request stream to Express, which should keep them. Locally they arrive intact (PR 3); PR 5 confirmed it on a preview deployment.
- **Sandbox lifetime.** Seven days is enough for PR 3's testing and a recording, not for a live demo. That is why the demo runs on the simulated provider.
- **Simulation that drifts from Stripe.** The simulated provider can only be trusted as far as it matches Stripe's behaviour. Both providers pass the same contract tests for the provider interface.

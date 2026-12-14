# ADR 0019: Payments behind a provider interface: Stripe (test mode) and a simulated provider

- **Status:** Accepted (2026-12-13)
- **Date:** 2026-12-13

## Context

M3 adds online payment to the public checkout. The obvious choice is Stripe: it is what most job descriptions mean by "payments integration", and its Checkout, webhooks and idempotency model are worth demonstrating properly.

But Stripe does not support accounts registered in Pakistan, where this project's owner lives. Stripe's anonymous **sandbox** (`stripe sandbox create`) gives working test keys with no account, and **it expires after 7 days**. That is fine for development and a recording, but the live demo has to take payments at any time, for as long as the project is online. Registering the account under another country is not an option.

## Decision

1. **A `PaymentProvider` interface** (create, fetch and expire a checkout session; create and fetch a refund; all idempotent by key). The rest of the API only knows the interface and the provider-neutral `PaymentEvent` that `processPaymentEvent` consumes (ADR 0020).
2. **Two implementations:**
   - **`stripe`:** the `stripe` SDK against Stripe Checkout, with signed webhooks. **Test keys only:** `sk_test_…`, or a restricted `rk_test_…` (a sandbox's keys are `rkcs_test_…`). A live key is refused at start-up and payments report `misconfigured`. A restricted key with only Checkout Sessions, Refunds and read access is recommended.
   - **`simulated`:** stores its sessions and refunds in MongoDB, serves a clearly labelled demo payment page (Pay, Decline, Cancel), and emits the same events through the same `processPaymentEvent`. **It delivers every event twice**, so the demo keeps exercising duplicate handling.
3. **Chosen by setting:** `PAYMENTS_PROVIDER` = `off` (default; M2 behaviour, staff mark orders paid), `simulated`, or `stripe` (with `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`). A bad setting never stops the API: payments become `misconfigured` and `/api/ready` says so, the same pattern as image storage and the schedule.
4. **Production runs `simulated`.** Stripe runs locally and in a dated preview while a sandbox lives. A recorded walkthrough shows a real Stripe test payment.
5. **Both implementations pass one shared contract test suite**, so the simulation can't quietly drift from what the Stripe adapter does.

## Alternatives considered

- **Stripe only, refreshing the sandbox every 7 days.** Needs manual key rotation weekly, forever, and the demo breaks the week it's forgotten.
- **Another provider available in Pakistan** (local gateways, or ones that work through a merchant of record). Their test modes need business registration, or they are not what MERN job ads mean. The provider interface keeps this option open.
- **`stripe-mock`.** Stateless and sends no webhooks: it can't play the part that matters.
- **Only simulated.** Proves the design but not the integration. The Stripe adapter is real code, tested against Stripe's own signing and a live sandbox.
- **Stripe Connect** (one connected account per shop). It is the right model for a real multi-shop platform, but needs a supported platform account. Out of scope. All shops share one platform account, and the docs say so.

## Consequences

- A reviewer can try payments on the live demo at any moment, and the code shows a real Stripe integration next to it.
- One more abstraction to maintain, and it is honest only while the contract tests hold.
- Moving to live payments later means replacing the test-key rule and adding Connect. Neither touches order processing.

// Checks the Stripe adapter against a real Stripe test account or sandbox (ADR 0019):
// creates a Checkout Session, repeats the request with the same idempotency key, fetches
// it, and closes it. Nothing is paid and no shop data is touched.
//
//   pnpm stripe:smoke [CURRENCY]   (default USD; reads STRIPE_SECRET_KEY and
//                                   STRIPE_WEBHOOK_SECRET from .env.stripe.local,
//                                   DEPLOYMENT.md "Stripe")
//
// Prints ids and states only, never a key.
import { randomUUID } from 'node:crypto';
import { currencySchema } from '@stockroom/shared';
import { createStripeProvider } from '../src/modules/payments/stripe/stripe-provider.ts';

const secretKey = process.env.STRIPE_SECRET_KEY ?? '';
const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET ?? '';
if (!/^(sk|rk|rkcs)_test_/.test(secretKey)) {
  console.error('STRIPE_SECRET_KEY must be set to a test key (see DEPLOYMENT.md, "Stripe").');
  process.exit(1);
}

const stripe = createStripeProvider({ secretKey, webhookSecret });
const ref = randomUUID();
const input = {
  orgId: '000000000000000000000001',
  orderId: '000000000000000000000002',
  orderNumber: 1001,
  shopSlug: 'smoke-test',
  currency: currencySchema.parse(process.argv[2] ?? 'USD'),
  lines: [
    { name: 'Smoke test mug', unitAmountMinor: 1250, quantity: 2 },
    { name: 'Smoke test tee (Red / L)', unitAmountMinor: 1999, quantity: 1 },
  ],
  customerEmail: 'smoke@example.com',
  expiresAt: new Date(Date.now() + 30 * 60_000),
  returnUrl: 'http://localhost:5173/shop/smoke-test/order/return',
  idempotencyKey: `smoke:${ref}`,
};

const created = await stripe.createCheckout(input);
console.log('created  ', summary(created));
const again = await stripe.createCheckout(input);
console.log(
  'same key ',
  again.id === created.id ? 'same session (idempotent)' : `DIFFERENT: ${again.id}`,
);
console.log(
  'fetched  ',
  summary(await stripe.getCheckout({ orgId: input.orgId, sessionId: created.id })),
);
console.log(
  'expired  ',
  summary(await stripe.expireCheckout({ orgId: input.orgId, sessionId: created.id })),
);
console.log(
  'again    ',
  summary(await stripe.expireCheckout({ orgId: input.orgId, sessionId: created.id })),
);

function summary(session: Awaited<ReturnType<typeof stripe.getCheckout>>) {
  return {
    id: session.id.slice(0, 12) + '…',
    status: session.status,
    paid: session.paid,
    amountMinor: session.amountMinor,
    currency: session.currency,
    minutesOpen: Math.round((session.expiresAt.getTime() - Date.now()) / 60_000),
    page: session.url === null ? null : new URL(session.url).host,
    metadata: session.metadata,
  };
}

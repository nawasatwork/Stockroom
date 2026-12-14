// The Stripe adapter (ADR 0019) against a fake of Stripe's HTTP API, through the real SDK:
// what it sends, how it reads the answers, how Stripe's errors become PaymentProviderError,
// and webhook signatures (ADR 0020). No network, no database.
import { beforeEach, describe, expect, it } from 'vitest';
import { PaymentProviderError, type CheckoutInput } from '../src/modules/payments/provider.ts';
import {
  WebhookSignatureError,
  createStripeProvider,
} from '../src/modules/payments/stripe/stripe-provider.ts';
import {
  TEST_STRIPE_KEY,
  TEST_WEBHOOK_SECRET,
  createFakeStripe,
  signedEvent,
} from './helpers/fake-stripe.ts';

const fake = createFakeStripe();
const stripe = createStripeProvider({
  secretKey: TEST_STRIPE_KEY,
  webhookSecret: TEST_WEBHOOK_SECRET,
  httpClient: fake.httpClient,
  maxNetworkRetries: 0,
});

beforeEach(() => {
  fake.reset();
});

const orgId = '0123456789abcdef01234567';
const expiresAt = new Date('2030-01-01T10:30:00Z');

function input(overrides: Partial<CheckoutInput> = {}): CheckoutInput {
  return {
    orgId,
    orderId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
    orderNumber: 1001,
    shopSlug: 'corner-shop',
    currency: 'USD',
    lines: [
      { name: 'Mug', unitAmountMinor: 1250, quantity: 2 },
      { name: 'Tee (Red / L)', unitAmountMinor: 1999, quantity: 1 },
    ],
    customerEmail: 'ann@example.com',
    expiresAt,
    returnUrl: 'http://localhost:5173/shop/corner-shop/order/return',
    idempotencyKey: 'checkout:aaaaaaaaaaaaaaaaaaaaaaaa',
    ...overrides,
  };
}

describe('creating a checkout session', () => {
  it('sends the order as card-only line items, with our metadata and the idempotency key', async () => {
    const session = await stripe.createCheckout(input());
    const [request] = fake.requests;
    expect(request).toMatchObject({
      method: 'POST',
      path: '/v1/checkout/sessions',
      idempotencyKey: 'checkout:aaaaaaaaaaaaaaaaaaaaaaaa',
    });
    const params = Object.fromEntries(request?.params ?? []);
    expect(params).toMatchObject({
      mode: 'payment',
      'allowed_payment_method_types[0]': 'card',
      'adaptive_pricing[enabled]': 'false',
      'line_items[0][quantity]': '2',
      'line_items[0][price_data][currency]': 'usd',
      'line_items[0][price_data][unit_amount]': '1250',
      'line_items[0][price_data][product_data][name]': 'Mug',
      'line_items[1][price_data][product_data][name]': 'Tee (Red / L)',
      customer_email: 'ann@example.com',
      success_url: 'http://localhost:5173/shop/corner-shop/order/return',
      cancel_url: 'http://localhost:5173/shop/corner-shop/order/return',
      client_reference_id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      'metadata[orgId]': orgId,
      'metadata[orderId]': 'aaaaaaaaaaaaaaaaaaaaaaaa',
      'metadata[orderNumber]': '1001',
      'payment_intent_data[metadata][orgId]': orgId,
    });
    // A minute more than asked: Stripe counts 30 minutes from when the request arrives.
    expect(Number(params.expires_at)).toBe(expiresAt.getTime() / 1000 + 60);

    expect(session).toMatchObject({
      status: 'open',
      paid: false,
      paymentId: null,
      amountMinor: 4499,
      currency: 'USD',
      url: expect.stringMatching(/^https:\/\/checkout\.stripe\.com\//) as unknown,
      metadata: { orgId, orderId: 'aaaaaaaaaaaaaaaaaaaaaaaa' },
    });
  });

  it('returns the same session when the same order is sent again, even later', async () => {
    // As checkout does it: the payment window starts now.
    const order = input({ expiresAt: new Date(Date.now() + 30 * 60_000) });
    const first = await stripe.createCheckout(order);
    // Later: nothing in the request may depend on the current time, or Stripe refuses the
    // replayed key (what the real sandbox did before this was fixed).
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const again = await stripe.createCheckout(order);
    expect(again.id).toBe(first.id);
    expect(fake.sessions.size).toBe(1);
  });

  it('leaves out the email for an order without one', async () => {
    await stripe.createCheckout(input({ customerEmail: null, idempotencyKey: 'checkout:b' }));
    expect(fake.requests[0]?.params.has('customer_email')).toBe(false);
  });
});

describe("reading Stripe's answers", () => {
  it('reports a paid session with its payment, and expires only open ones', async () => {
    const created = await stripe.createCheckout(input());
    const ref = { orgId, sessionId: created.id };

    const intent = fake.complete(created.id).payment_intent;
    expect(await stripe.getCheckout(ref)).toMatchObject({
      status: 'complete',
      paid: true,
      paymentId: intent,
      url: null,
    });
    // Expiring a paid session: Stripe refuses, the adapter reports the session as it is.
    expect((await stripe.expireCheckout(ref)).status).toBe('complete');

    const other = await stripe.createCheckout(input({ idempotencyKey: 'checkout:other' }));
    const otherRef = { orgId, sessionId: other.id };
    expect(await stripe.expireCheckout(otherRef)).toMatchObject({ status: 'expired', url: null });
    expect((await stripe.expireCheckout(otherRef)).status).toBe('expired');
  });

  it('refunds by payment, once per idempotency key', async () => {
    const created = await stripe.createCheckout(input());
    const intent = fake.complete(created.id).payment_intent ?? '';
    const request = {
      orgId,
      orderId: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      paymentId: intent,
      amountMinor: 4499,
      idempotencyKey: `late-refund:${created.id}`,
    };
    const refund = await stripe.refund(request);
    expect(refund).toEqual({
      id: expect.stringMatching(/^re_/) as unknown,
      status: 'succeeded',
      amountMinor: 4499,
      paymentId: intent,
      metadata: { orgId, orderId: 'aaaaaaaaaaaaaaaaaaaaaaaa' },
    });
    expect((await stripe.refund(request)).id).toBe(refund.id);
    expect(fake.refunds.size).toBe(1);
    // Fetched again later (a refund event, the scheduled pass): the same refund.
    expect(await stripe.getRefund({ orgId, refundId: refund.id })).toEqual(refund);
  });

  it('turns refund events into one kind, found by the metadata we attached', () => {
    const { payload, header } = signedEvent({
      id: 'evt_refund',
      type: 'refund.failed',
      object: { id: 're_1', object: 'refund', metadata: { orgId, orderId: 'x' } },
    });
    expect(stripe.parseWebhook(Buffer.from(payload), header)).toEqual({
      id: 'evt_refund',
      type: 'refund.updated',
      providerType: 'refund.failed',
      objectId: 're_1',
      orgId,
    });
  });
});

describe("Stripe's errors", () => {
  it('are "rejected" when Stripe refuses the request, "unavailable" otherwise', async () => {
    const kindOf = async (promise: Promise<unknown>) => {
      try {
        await promise;
      } catch (error) {
        if (error instanceof PaymentProviderError) return error.kind;
        throw error;
      }
      throw new Error('Expected a failure');
    };

    expect(await kindOf(stripe.getCheckout({ orgId, sessionId: 'cs_test_unknown' }))).toBe(
      'rejected',
    );
    // As the sandbox answered for PKR and KWD.
    fake.failNext({
      status: 400,
      json: { error: { type: 'invalid_request_error', message: 'Invalid currency: kwd.' } },
    });
    expect(await kindOf(stripe.createCheckout(input()))).toBe('rejected');

    fake.failNext({ status: 500, json: { error: { type: 'api_error', message: 'Oops' } } });
    expect(await kindOf(stripe.createCheckout(input()))).toBe('unavailable');
    // Our own key being wrong is not the customer's fault, and not "unknown session".
    fake.failNext({
      status: 401,
      json: { error: { type: 'invalid_request_error', message: 'Invalid API Key provided' } },
    });
    expect(await kindOf(stripe.getCheckout({ orgId, sessionId: 'cs_test_x' }))).toBe('unavailable');
  });
});

describe('webhook signatures (ADR 0020)', () => {
  const session = { id: 'cs_test_1', object: 'checkout.session', metadata: { orgId } };
  const completed = { id: 'evt_1', type: 'checkout.session.completed', object: session };

  it('accepts a correctly signed event and keeps only what processing needs', () => {
    const { payload, header } = signedEvent(completed);
    expect(stripe.parseWebhook(Buffer.from(payload), header)).toEqual({
      id: 'evt_1',
      type: 'checkout.completed',
      providerType: 'checkout.session.completed',
      objectId: 'cs_test_1',
      orgId,
    });
    const expired = signedEvent({ ...completed, type: 'checkout.session.expired' });
    expect(stripe.parseWebhook(Buffer.from(expired.payload), expired.header).type).toBe(
      'checkout.expired',
    );
    // Not one of ours: no shop in its metadata.
    const other = signedEvent({
      id: 'evt_2',
      type: 'customer.created',
      object: { id: 'cus_1', object: 'customer', metadata: {} },
    });
    expect(stripe.parseWebhook(Buffer.from(other.payload), other.header)).toMatchObject({
      type: 'other',
      orgId: null,
    });
  });

  it('refuses a changed body, another secret, an old signature, or none', () => {
    const { payload, header } = signedEvent(completed);
    const refused = (body: string, signature: string | undefined) => () =>
      stripe.parseWebhook(Buffer.from(body), signature);

    expect(refused(payload.replace('evt_1', 'evt_9'), header)).toThrow(WebhookSignatureError);
    const forged = signedEvent(completed, { secret: `whsec_${'9'.repeat(32)}` });
    expect(refused(forged.payload, forged.header)).toThrow(WebhookSignatureError);
    // Six minutes old: past Stripe's 5-minute tolerance, so a captured request can't be replayed.
    const old = signedEvent(completed, { timestamp: Math.floor(Date.now() / 1000) - 6 * 60 });
    expect(refused(old.payload, old.header)).toThrow(WebhookSignatureError);
    expect(refused(payload, undefined)).toThrow(WebhookSignatureError);
    expect(refused(payload, '')).toThrow(WebhookSignatureError);
  });
});

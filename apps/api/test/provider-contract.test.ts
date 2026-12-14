// One contract, both providers (ADR 0019): the simulated provider is only an honest stand-in
// for Stripe while it behaves the same where order processing depends on it. Stripe runs
// here against helpers/fake-stripe.ts, whose behaviour was checked against a real sandbox
// (pnpm stripe:smoke).
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { connectMongo, disconnectMongo } from '../src/db/mongo.ts';
import { unscoped } from '../src/lib/tenant-context.ts';
import {
  PaymentProviderError,
  type CheckoutInput,
  type PaymentProvider,
  type SessionRef,
} from '../src/modules/payments/provider.ts';
import { SimulatedPaymentModel } from '../src/modules/payments/simulated/simulated-payment.model.ts';
import { createSimulatedProvider } from '../src/modules/payments/simulated/simulated-provider.ts';
import { createStripeProvider } from '../src/modules/payments/stripe/stripe-provider.ts';
import { TEST_APP_ORIGIN } from './helpers/app-config.ts';
import { captureLogger } from './helpers/capture-logger.ts';
import { TEST_STRIPE_KEY, TEST_WEBHOOK_SECRET, createFakeStripe } from './helpers/fake-stripe.ts';
import { startMongoReplicaSet } from './helpers/mongo.ts';

let replSet: MongoMemoryReplSet;

beforeAll(async () => {
  replSet = await startMongoReplicaSet();
  await connectMongo(replSet.getUri('stockroom_contract_test'), captureLogger().logger);
  await SimulatedPaymentModel.syncIndexes();
});

afterAll(async () => {
  await disconnectMongo();
  await replSet.stop();
});

const fake = createFakeStripe();
const simulated = createSimulatedProvider({ appOrigin: TEST_APP_ORIGIN });

beforeEach(async () => {
  fake.reset();
  await unscoped('test clean-up', () => SimulatedPaymentModel.deleteMany({}));
});

interface Subject {
  provider: PaymentProvider;
  /** The customer pays on the provider's page. */
  pay: (ref: SessionRef) => Promise<void>;
}

const subjects: Record<string, Subject> = {
  simulated: {
    provider: simulated,
    pay: async (ref) => {
      await simulated.pay(ref);
    },
  },
  stripe: {
    provider: createStripeProvider({
      secretKey: TEST_STRIPE_KEY,
      webhookSecret: TEST_WEBHOOK_SECRET,
      httpClient: fake.httpClient,
      maxNetworkRetries: 0,
    }),
    pay: (ref) => {
      fake.complete(ref.sessionId);
      return Promise.resolve();
    },
  },
};

describe.each(Object.entries(subjects))('the %s provider', (_name, { provider, pay }) => {
  const orgId = new Types.ObjectId().toString();
  let orders = 0;

  function input(): CheckoutInput {
    orders += 1;
    const orderId = new Types.ObjectId().toString();
    return {
      orgId,
      orderId,
      orderNumber: 1000 + orders,
      shopSlug: 'contract-shop',
      currency: 'USD',
      lines: [{ name: 'Mug', unitAmountMinor: 1250, quantity: 2 }],
      customerEmail: 'ann@example.com',
      expiresAt: new Date(Date.now() + 30 * 60_000),
      returnUrl: `${TEST_APP_ORIGIN}/shop/contract-shop/order/return`,
      idempotencyKey: `checkout:${orderId}`,
    };
  }

  it('opens one session per idempotency key, with our metadata and the total', async () => {
    const order = input();
    const created = await provider.createCheckout(order);
    expect(await provider.createCheckout(order)).toMatchObject({ id: created.id });
    expect(created).toMatchObject({
      status: 'open',
      paid: false,
      paymentId: null,
      amountMinor: 2500,
      currency: 'USD',
      metadata: { orgId, orderId: order.orderId },
    });
    expect(created.url).not.toBeNull();
    // Closes after the 30-minute window, before the 40-minute hold.
    const minutes = (created.expiresAt.getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(29);
    expect(minutes).toBeLessThan(40);
  });

  it('reports a paid session as complete and paid, with a payment to refund', async () => {
    const created = await provider.createCheckout(input());
    const ref = { orgId, sessionId: created.id };
    await pay(ref);
    const paid = await provider.getCheckout(ref);
    expect(paid).toMatchObject({ status: 'complete', paid: true, url: null });
    expect(paid.paymentId).not.toBeNull();
  });

  it('expires only an open session, and reports a paid one as it is', async () => {
    const open = await provider.createCheckout(input());
    const openRef = { orgId, sessionId: open.id };
    expect(await provider.expireCheckout(openRef)).toMatchObject({ status: 'expired', url: null });
    expect((await provider.expireCheckout(openRef)).status).toBe('expired');

    const paid = await provider.createCheckout(input());
    const paidRef = { orgId, sessionId: paid.id };
    await pay(paidRef);
    expect((await provider.expireCheckout(paidRef)).status).toBe('complete');
  });

  it('refunds a payment once per idempotency key', async () => {
    const order = input();
    const created = await provider.createCheckout(order);
    const ref = { orgId, sessionId: created.id };
    await pay(ref);
    const paymentId = (await provider.getCheckout(ref)).paymentId ?? '';
    const request = {
      orgId,
      orderId: order.orderId,
      paymentId,
      amountMinor: 2500,
      idempotencyKey: `late-refund:${created.id}`,
    };
    const refund = await provider.refund(request);
    expect(refund).toMatchObject({
      status: 'succeeded',
      amountMinor: 2500,
      paymentId,
      metadata: { orgId, orderId: order.orderId },
    });
    expect((await provider.refund(request)).id).toBe(refund.id);
    // A refund event or the scheduled pass fetches it again: the same refund.
    expect(await provider.getRefund({ orgId, refundId: refund.id })).toEqual(refund);
  });

  it('rejects a session or refund it does not know', async () => {
    const unknown = provider.getCheckout({ orgId, sessionId: 'cs_test_nope' });
    await expect(unknown).rejects.toBeInstanceOf(PaymentProviderError);
    await expect(unknown).rejects.toMatchObject({ kind: 'rejected' });
    const noRefund = provider.getRefund({ orgId, refundId: 're_nope' });
    await expect(noRefund).rejects.toMatchObject({ kind: 'rejected' });
  });
});

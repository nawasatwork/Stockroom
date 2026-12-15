// Staff refunds of orders paid online (ADR 0021 §6), through the HTTP API with Stripe's HTTP
// API faked (helpers/fake-stripe.ts): one refund at a time, never paid out twice, and the
// order refunded only when the provider confirms, whether that comes in its answer, in a
// refund event, or from the scheduled pass.
import { orderSchema, productSchema, checkoutResponseSchema, type Order } from '@stockroom/shared';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { connectMongo, disconnectMongo } from '../src/db/mongo.ts';
import { unscoped, withTenant } from '../src/lib/tenant-context.ts';
import { AuditEventModel } from '../src/modules/audit/audit.model.ts';
import { SessionModel } from '../src/modules/auth/session.model.ts';
import { ProductModel } from '../src/modules/catalogue/product.model.ts';
import { StockMovementModel } from '../src/modules/catalogue/stock-movement.model.ts';
import { VariantModel } from '../src/modules/catalogue/variant.model.ts';
import { CounterModel } from '../src/modules/orders/counter.model.ts';
import { OrderModel } from '../src/modules/orders/order.model.ts';
import { MembershipModel } from '../src/modules/orgs/membership.model.ts';
import { OrganisationModel } from '../src/modules/orgs/organisation.model.ts';
import { PaymentEventModel } from '../src/modules/payments/payment-event.model.ts';
import { settleStuckRefunds } from '../src/modules/payments/refunds.service.ts';
import { createStripeProvider } from '../src/modules/payments/stripe/stripe-provider.ts';
import { UserModel } from '../src/modules/users/user.model.ts';
import { testAppConfig } from './helpers/app-config.ts';
import { captureLogger } from './helpers/capture-logger.ts';
import {
  TEST_STRIPE_KEY,
  TEST_WEBHOOK_SECRET,
  createFakeStripe,
  signedEvent,
} from './helpers/fake-stripe.ts';
import { startMongoReplicaSet } from './helpers/mongo.ts';
import { codeOf, orgFixtures, type TestUser } from './helpers/org-fixtures.ts';

const fake = createFakeStripe();
const provider = createStripeProvider({
  secretKey: TEST_STRIPE_KEY,
  webhookSecret: TEST_WEBHOOK_SECRET,
  httpClient: fake.httpClient,
  maxNetworkRetries: 0,
});
const app = createApp({
  ...testAppConfig,
  logger: captureLogger().logger,
  readinessChecks: [],
  paymentProvider: provider,
});
const { user, api, createOrg, addMember } = orgFixtures(app);

let replSet: MongoMemoryReplSet;

beforeAll(async () => {
  replSet = await startMongoReplicaSet();
  await connectMongo(replSet.getUri('stockroom_refunds_test'), captureLogger().logger);
  for (const m of [UserModel, SessionModel, OrganisationModel, MembershipModel]) {
    await m.syncIndexes();
  }
  for (const m of [ProductModel, VariantModel, StockMovementModel, OrderModel, CounterModel]) {
    await m.syncIndexes();
  }
  await PaymentEventModel.syncIndexes();
});

afterAll(async () => {
  await disconnectMongo();
  await replSet.stop();
});

beforeEach(async () => {
  fake.reset();
  await UserModel.deleteMany({});
  await SessionModel.deleteMany({});
  await OrganisationModel.deleteMany({});
  await MembershipModel.deleteMany({});
  await AuditEventModel.deleteMany({});
  await unscoped('test clean-up across shops', async () => {
    await ProductModel.deleteMany({});
    await VariantModel.deleteMany({});
    await StockMovementModel.deleteMany({});
    await OrderModel.deleteMany({});
    await CounterModel.deleteMany({});
    await PaymentEventModel.deleteMany({});
  });
});

interface Paid {
  owner: TestUser;
  orgId: string;
  orderId: string;
  variantId: string;
}

let shops = 0;

/** An order of two mugs at 12.50, checked out and paid on Stripe's page. */
async function paidOrder(): Promise<Paid> {
  shops += 1;
  const owner = await user(`Owner${String(shops)}`);
  const orgId = await createOrg(owner, `Refund Shop ${String(shops)}`);
  await api(owner, 'patch', `/orgs/${orgId}`).send({ shopOpen: true }).expect(200);
  const product = await api(owner, 'post', `/orgs/${orgId}/products`)
    .send({ name: 'Mug', status: 'active', variant: { sku: 'MUG', priceMinor: 1250, onHand: 5 } })
    .expect(201);
  const variantId = productSchema.parse(product.body).variants[0]?.id ?? '';
  const org = await OrganisationModel.findById(orgId);
  const res = await api(undefined, 'post', `/shop/${org?.slug ?? ''}/checkout`)
    .send({
      customer: { name: 'Ann', email: 'ann@example.com' },
      lines: [{ variantId, quantity: 2 }],
    })
    .expect(201);
  expect(checkoutResponseSchema.parse(res.body).payment).not.toBeNull();

  const order = await unscoped('test: the checkout order', () => OrderModel.findOne({ orgId }));
  const sessionId = order?.payment?.sessionId ?? '';
  fake.complete(sessionId);
  const { payload, header } = signedEvent({
    id: `evt_paid_${String(shops)}`,
    type: 'checkout.session.completed',
    object: { id: sessionId, object: 'checkout.session', metadata: { orgId } },
  });
  await webhook(payload, header).expect(200);
  const paid = { owner, orgId, orderId: order?._id.toString() ?? '', variantId };
  expect((await staffOrder(paid)).status).toBe('paid');
  fake.requests.length = 0;
  return paid;
}

function webhook(payload: string, header: string) {
  return request(app)
    .post('/api/payments/stripe/webhook')
    .set('Content-Type', 'application/json')
    .set('Stripe-Signature', header)
    .send(payload);
}

function refundEvent(p: Paid, refundId: string, id: string) {
  return signedEvent({
    id,
    type: 'refund.updated',
    object: { id: refundId, object: 'refund', metadata: { orgId: p.orgId, orderId: p.orderId } },
  });
}

function refund(p: Paid, as: TestUser = p.owner) {
  return api(as, 'post', `/orgs/${p.orgId}/orders/${p.orderId}/transitions`).send({
    to: 'refunded',
    reason: 'Customer changed their mind',
  });
}

async function staffOrder(p: Paid): Promise<Order> {
  return orderSchema.parse(
    (await api(p.owner, 'get', `/orgs/${p.orgId}/orders/${p.orderId}`).expect(200)).body,
  );
}

async function stock(p: Paid) {
  const variant = await withTenant(p.orgId, () =>
    VariantModel.findOne({ orgId: p.orgId, _id: p.variantId }),
  );
  return { onHand: variant?.onHand, reserved: variant?.reserved };
}

function refundCalls() {
  return fake.requests
    .filter((r) => r.method === 'POST' && r.path === '/v1/refunds')
    .map((r) => [r.idempotencyKey, r.params.get('amount')]);
}

describe('refunding an order paid online', () => {
  it('refunds in full through the provider, then puts the stock back', async () => {
    const p = await paidOrder();
    expect(await stock(p)).toEqual({ onHand: 3, reserved: 0 });

    const res = await refund(p).expect(200);
    const order = orderSchema.parse(res.body);
    expect(order).toMatchObject({ status: 'refunded', payment: { status: 'refunded' } });
    expect(order.payment?.refundId).toMatch(/^re_/);
    expect(order.history.at(-1)).toMatchObject({
      from: 'paid',
      to: 'refunded',
      reason: 'Customer changed their mind',
      actor: { id: p.owner.id },
    });
    expect(refundCalls()).toEqual([[`refund:${p.orderId}:1`, '2500']]);
    expect(await stock(p)).toEqual({ onHand: 5, reserved: 0 });

    const actions = await AuditEventModel.find({ orgId: p.orgId }).distinct('action');
    expect(actions).toEqual(expect.arrayContaining(['payment.refund_requested']));
  });

  it('refunds a fulfilled order without touching stock: the goods have left', async () => {
    const p = await paidOrder();
    await api(p.owner, 'post', `/orgs/${p.orgId}/orders/${p.orderId}/transitions`)
      .send({ to: 'fulfilled' })
      .expect(200);
    await refund(p).expect(200);
    expect((await staffOrder(p)).status).toBe('refunded');
    expect(await stock(p)).toEqual({ onHand: 3, reserved: 0 });
  });

  it('is for owners and admins only', async () => {
    const p = await paidOrder();
    const staff = await user(`Staff${String(shops)}`);
    await addMember(p.orgId, staff, 'staff');
    await refund(p, staff).expect(403);
    expect(refundCalls()).toEqual([]);
  });

  it('sends one refund however often it is asked for at once', async () => {
    const p = await paidOrder();
    fake.refundsWillBe('pending'); // stays in progress, so later clicks meet it

    const answers = await Promise.all([refund(p), refund(p), refund(p)]);
    const statuses = answers.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 409, 409]);
    for (const r of answers.filter((a) => a.status === 409)) {
      expect(codeOf(r)).toBe('REFUND_IN_PROGRESS');
    }
    expect(refundCalls()).toEqual([[`refund:${p.orderId}:1`, '2500']]);
    // Still paid: nothing is refunded until the provider confirms.
    expect(await staffOrder(p)).toMatchObject({
      status: 'paid',
      payment: { status: 'refund_pending' },
    });
    expect(await stock(p)).toEqual({ onHand: 3, reserved: 0 });
  });

  it('becomes refunded when the refund event confirms it, once', async () => {
    const p = await paidOrder();
    fake.refundsWillBe('pending');
    const pending = orderSchema.parse((await refund(p).expect(200)).body);
    const refundId = pending.payment?.refundId ?? '';

    // The event for "created" arrives while the bank is still working on it.
    const created = refundEvent(p, refundId, 'evt_re_created');
    expect((await webhook(created.payload, created.header).expect(200)).body).toMatchObject({
      result: 'no_change',
    });

    fake.settleRefund(refundId, 'succeeded');
    const updated = refundEvent(p, refundId, 'evt_re_updated');
    expect((await webhook(updated.payload, updated.header).expect(200)).body).toMatchObject({
      result: 'applied',
    });
    expect((await webhook(updated.payload, updated.header).expect(200)).body).toMatchObject({
      result: 'duplicate',
    });
    const order = await staffOrder(p);
    expect(order).toMatchObject({ status: 'refunded', payment: { status: 'refunded' } });
    // Credited to the provider's confirmation, not to the member who asked.
    expect(order.history.at(-1)).toMatchObject({ to: 'refunded', actor: null });
    expect(await stock(p)).toEqual({ onHand: 5, reserved: 0 });
  });

  it('shows a failed refund, and a retry uses a new key', async () => {
    const p = await paidOrder();
    fake.refundsWillBe('failed');
    const failed = orderSchema.parse((await refund(p).expect(200)).body);
    expect(failed).toMatchObject({ status: 'paid', payment: { status: 'refund_failed' } });
    const audit = await AuditEventModel.findOne({ action: 'payment.refund_failed' }).lean();
    expect(audit?.meta).toMatchObject({ providerStatus: 'failed' });

    fake.refundsWillBe('succeeded');
    await refund(p).expect(200);
    expect(refundCalls()).toEqual([
      [`refund:${p.orderId}:1`, '2500'],
      [`refund:${p.orderId}:2`, '2500'],
    ]);
    expect((await staffOrder(p)).status).toBe('refunded');
  });

  it('marks it failed when the provider refuses, and says nothing was refunded', async () => {
    const p = await paidOrder();
    fake.failNext({
      status: 400,
      json: { error: { type: 'invalid_request_error', message: 'Charge already refunded' } },
    });
    const res = await refund(p).expect(502);
    expect(codeOf(res)).toBe('PAYMENT_PROVIDER_ERROR');
    expect((res.body as { detail: string }).detail).toContain('Nothing was refunded');
    expect((await staffOrder(p)).payment?.status).toBe('refund_failed');
  });

  it("can't refund twice: a refunded order is final", async () => {
    const p = await paidOrder();
    await refund(p).expect(200);
    expect(codeOf(await refund(p).expect(409))).toBe('INVALID_TRANSITION');
    expect(refundCalls()).toHaveLength(1);
  });
});

describe('refunds left pending (the scheduled pass)', () => {
  it('asks again with the same key when the provider did not answer', async () => {
    const p = await paidOrder();
    fake.failNext({ status: 500, json: { error: { type: 'api_error', message: 'Down' } } });
    const res = await refund(p).expect(502);
    expect((res.body as { detail: string }).detail).toContain('stays pending');
    expect((await staffOrder(p)).payment?.status).toBe('refund_pending');
    // A click meanwhile doesn't start a second refund.
    expect(codeOf(await refund(p).expect(409))).toBe('REFUND_IN_PROGRESS');

    // Too early: left alone.
    expect(await settleStuckRefunds(provider, new Date())).toEqual({ settled: 0, pending: 0 });
    const later = new Date(Date.now() + 16 * 60_000);
    expect(await settleStuckRefunds(provider, later)).toEqual({ settled: 1, pending: 0 });
    expect(refundCalls()).toEqual([
      [`refund:${p.orderId}:1`, '2500'],
      [`refund:${p.orderId}:1`, '2500'],
    ]);
    expect(await staffOrder(p)).toMatchObject({
      status: 'refunded',
      payment: { status: 'refunded' },
    });
    expect(await stock(p)).toEqual({ onHand: 5, reserved: 0 });
  });

  it('asks the provider how a pending refund ended when no event came', async () => {
    const p = await paidOrder();
    fake.refundsWillBe('pending');
    const refundId = orderSchema.parse((await refund(p).expect(200)).body).payment?.refundId;
    const later = new Date(Date.now() + 16 * 60_000);
    expect(await settleStuckRefunds(provider, later)).toEqual({ settled: 0, pending: 1 });

    fake.settleRefund(refundId ?? '', 'canceled');
    expect(await settleStuckRefunds(provider, later)).toEqual({ settled: 1, pending: 0 });
    expect(await staffOrder(p)).toMatchObject({
      status: 'paid',
      payment: { status: 'refund_failed' },
    });
  });
});

describe('refund events that are not about a refund we asked for', () => {
  it('acknowledges a refund made outside Stockroom, and an unknown refund', async () => {
    const p = await paidOrder();
    const outside = signedEvent({
      id: 'evt_dashboard',
      type: 'refund.created',
      object: { id: 're_dashboard', object: 'refund', metadata: {} },
    });
    expect((await webhook(outside.payload, outside.header).expect(200)).body).toMatchObject({
      result: 'not_ours',
    });
    const unknown = refundEvent(p, 're_unknown', 'evt_unknown');
    expect((await webhook(unknown.payload, unknown.header).expect(200)).body).toMatchObject({
      result: 'unknown_order',
    });
    expect((await staffOrder(p)).status).toBe('paid');
  });
});

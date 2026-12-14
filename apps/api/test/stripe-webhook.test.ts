// Stripe end to end through the HTTP API (ADRs 0019 to 0021), with Stripe's HTTP API faked
// (helpers/fake-stripe.ts) and webhooks signed the way Stripe signs them: checkout opens a
// Stripe Checkout page, the webhook verifies the raw body, and processing marks the order
// paid once however often the event comes.
import {
  checkoutResponseSchema,
  ordersResponseSchema,
  orderSchema,
  problemDetailsSchema,
  productSchema,
  type Order,
} from '@stockroom/shared';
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
const logs = captureLogger();
const app = createApp({
  ...testAppConfig,
  logger: logs.logger,
  readinessChecks: [],
  paymentProvider: provider,
});
const { user, api, createOrg } = orgFixtures(app);

let replSet: MongoMemoryReplSet;

beforeAll(async () => {
  replSet = await startMongoReplicaSet();
  await connectMongo(replSet.getUri('stockroom_stripe_test'), captureLogger().logger);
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

interface Placed {
  owner: TestUser;
  orgId: string;
  orderId: string;
  sessionId: string;
}

let shops = 0;

/** An open shop with a mug, and a checkout of two mugs: a Stripe page waiting for payment. */
async function placeCheckout(): Promise<Placed> {
  shops += 1;
  const owner = await user(`Owner${String(shops)}`);
  const orgId = await createOrg(owner, `Stripe Shop ${String(shops)}`);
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
  const { payment } = checkoutResponseSchema.parse(res.body);
  expect(payment?.url).toMatch(/^https:\/\/checkout\.stripe\.com\//);

  const orders = ordersResponseSchema.parse(
    (await api(owner, 'get', `/orgs/${orgId}/orders`).expect(200)).body,
  );
  const orderId = orders.orders[0]?.id ?? '';
  const order = await staffOrder({ owner, orgId, orderId, sessionId: '' });
  return { owner, orgId, orderId, sessionId: order.payment?.sessionId ?? '' };
}

async function staffOrder(p: Placed): Promise<Order> {
  return orderSchema.parse(
    (await api(p.owner, 'get', `/orgs/${p.orgId}/orders/${p.orderId}`).expect(200)).body,
  );
}

/** Stripe delivering an event: no cookies, no Origin, the raw JSON and its signature. */
function webhook(payload: string, header?: string, contentType = 'application/json') {
  const req = request(app)
    .post('/api/payments/stripe/webhook')
    .set('Content-Type', contentType)
    .set('User-Agent', 'Stripe/1.0 (+https://stripe.com/docs/webhooks)');
  return (header === undefined ? req : req.set('Stripe-Signature', header)).send(payload);
}

function completedEvent(p: Placed, id = 'evt_completed') {
  // The payload as Stripe sends it; processing fetches the session anyway (ADR 0020).
  return signedEvent({
    id,
    type: 'checkout.session.completed',
    object: { id: p.sessionId, object: 'checkout.session', metadata: { orgId: p.orgId } },
  });
}

describe('Stripe Checkout end to end', () => {
  it('opens a Stripe page for the order, keyed so a retry never opens a second one', async () => {
    const p = await placeCheckout();
    expect(p.sessionId).toMatch(/^cs_test_/);
    expect(fake.requests.map((r) => [r.method, r.path, r.idempotencyKey])).toEqual([
      ['POST', '/v1/checkout/sessions', `checkout:${p.orderId}`],
    ]);
    const session = fake.sessions.get(p.sessionId);
    expect(session).toMatchObject({
      amount_total: 2500,
      currency: 'usd',
      metadata: { orgId: p.orgId, orderId: p.orderId },
    });
  });

  it('marks the order paid from a signed webhook, once however often it is delivered', async () => {
    const p = await placeCheckout();
    fake.complete(p.sessionId);
    const { payload, header } = completedEvent(p);

    const first = await webhook(payload, header).expect(200);
    expect(first.body).toEqual({ received: true, result: 'applied' });
    const again = await webhook(payload, header).expect(200);
    expect(again.body).toEqual({ received: true, result: 'duplicate' });

    const order = await staffOrder(p);
    expect(order).toMatchObject({
      status: 'paid',
      payment: { provider: 'stripe', status: 'paid' },
    });
    expect(order.payment?.paymentId).toMatch(/^pi_test_/);
    const movements = await withTenant(p.orgId, () =>
      StockMovementModel.countDocuments({ orgId: p.orgId, reason: 'order_paid' }),
    );
    expect(movements).toBe(1);
  });

  it('decides from the session, not the payload: a "completed" event for an unpaid session changes nothing', async () => {
    const p = await placeCheckout();
    const { payload, header } = completedEvent(p);
    const res = await webhook(payload, header).expect(200);
    expect(res.body).toMatchObject({ result: 'no_change' });
    expect((await staffOrder(p)).status).toBe('pending');
  });

  it('waits for a delayed payment: paid only when Stripe says the money arrived', async () => {
    // Stripe's page can offer methods through Link (a bank debit, for example) even with
    // cards only allowed. Such a session completes first and is paid later.
    const p = await placeCheckout();
    fake.complete(p.sessionId, { paid: false });
    const done = completedEvent(p);
    expect((await webhook(done.payload, done.header).expect(200)).body).toMatchObject({
      result: 'no_change',
    });
    expect((await staffOrder(p)).status).toBe('pending');

    fake.settle(p.sessionId);
    const settled = signedEvent({
      id: 'evt_async_ok',
      type: 'checkout.session.async_payment_succeeded',
      object: { id: p.sessionId, object: 'checkout.session', metadata: { orgId: p.orgId } },
    });
    expect((await webhook(settled.payload, settled.header).expect(200)).body).toMatchObject({
      result: 'applied',
    });
    expect(await staffOrder(p)).toMatchObject({ status: 'paid', payment: { status: 'paid' } });
  });

  it('cancels the order when its Stripe page expires, and closes the page when staff cancel', async () => {
    const p = await placeCheckout();
    // Staff cancel: the page is expired at Stripe first.
    await api(p.owner, 'post', `/orgs/${p.orgId}/orders/${p.orderId}/transitions`)
      .send({ to: 'cancelled' })
      .expect(200);
    expect(fake.sessions.get(p.sessionId)?.status).toBe('expired');
    // Stripe then reports the expiry: nothing left to do.
    const { payload, header } = signedEvent({
      id: 'evt_expired',
      type: 'checkout.session.expired',
      object: { id: p.sessionId, object: 'checkout.session', metadata: { orgId: p.orgId } },
    });
    expect((await webhook(payload, header).expect(200)).body).toMatchObject({
      result: 'no_change',
    });

    const second = await placeCheckout();
    // Its 31 minutes pass at Stripe.
    const session = fake.sessions.get(second.sessionId);
    if (session === undefined) throw new Error('No session');
    session.status = 'expired';
    const expiry = signedEvent({
      id: 'evt_expired_2',
      type: 'checkout.session.expired',
      object: {
        id: second.sessionId,
        object: 'checkout.session',
        metadata: { orgId: second.orgId },
      },
    });
    expect((await webhook(expiry.payload, expiry.header).expect(200)).body).toMatchObject({
      result: 'applied',
    });
    expect(await staffOrder(second)).toMatchObject({
      status: 'cancelled',
      payment: { status: 'expired' },
    });
  });

  it('refunds through Stripe a payment that arrives after the order was cancelled', async () => {
    const p = await placeCheckout();
    await unscoped('test: the hold runs out', () =>
      OrderModel.updateMany({}, { $set: { holdUntil: new Date(Date.now() - 1000) } }),
    );
    await api(p.owner, 'get', `/orgs/${p.orgId}/orders`).expect(200); // releases it
    fake.complete(p.sessionId);
    const { payload, header } = completedEvent(p);
    expect((await webhook(payload, header).expect(200)).body).toMatchObject({
      result: 'late_refunded',
    });
    const refunds = fake.requests.filter((r) => r.path === '/v1/refunds');
    expect(refunds.map((r) => [r.idempotencyKey, r.params.get('amount')])).toEqual([
      [`late-refund:${p.sessionId}`, '2500'],
    ]);
    expect((await staffOrder(p)).payment?.status).toBe('late_refunded');
  });

  it('acknowledges events that are not about our orders', async () => {
    const other = signedEvent({
      id: 'evt_other',
      type: 'customer.created',
      object: { id: 'cus_1', object: 'customer', metadata: {} },
    });
    expect((await webhook(other.payload, other.header).expect(200)).body).toEqual({
      received: true,
      result: 'not_ours',
    });
  });
});

describe('the webhook refuses what Stripe did not send (ADR 0020)', () => {
  it('rejects a bad, old or missing signature with 400, before touching any order', async () => {
    const p = await placeCheckout();
    fake.complete(p.sessionId);
    const { payload, header } = completedEvent(p);

    const tampered = await webhook(payload.replace('evt_completed', 'evt_forged'), header).expect(
      400,
    );
    expect(codeOf(tampered)).toBe('SIGNATURE_INVALID');
    const forged = signedEvent(
      {
        id: 'evt_f',
        type: 'checkout.session.completed',
        object: { id: p.sessionId, metadata: { orgId: p.orgId } },
      },
      { secret: `whsec_${'9'.repeat(32)}` },
    );
    await webhook(forged.payload, forged.header).expect(400);
    // Six minutes old: past the 5-minute tolerance, so a captured delivery can't be replayed.
    const stale = signedEvent(
      {
        id: 'evt_old',
        type: 'checkout.session.completed',
        object: { id: p.sessionId, metadata: { orgId: p.orgId } },
      },
      { timestamp: Math.floor(Date.now() / 1000) - 6 * 60 },
    );
    await webhook(stale.payload, stale.header).expect(400);
    await webhook(payload).expect(400);

    expect((await staffOrder(p)).status).toBe('pending');
    const recorded = await withTenant(p.orgId, () =>
      PaymentEventModel.countDocuments({ orgId: p.orgId }),
    );
    expect(recorded).toBe(0);
    // Logged as a warning, without the body.
    expect(JSON.stringify(logs.lines)).toContain('Stripe webhook rejected');
    expect(JSON.stringify(logs.lines)).not.toContain('evt_forged');
  });

  it('takes JSON only, and the rest of the API still parses JSON as before', async () => {
    const { payload, header } = signedEvent({
      id: 'evt_x',
      type: 'customer.created',
      object: { id: 'cus_1', metadata: {} },
    });
    const res = await webhook(payload, header, 'text/plain').expect(415);
    expect(problemDetailsSchema.parse(res.body).code).toBe('UNSUPPORTED_MEDIA_TYPE');
    // A JSON route next to it: the body is parsed, so validation names the field.
    const login = await request(app)
      .post('/api/auth/login')
      .set('Sec-Fetch-Site', 'same-origin')
      .send({ email: 'not-an-email', password: 'x' })
      .expect(400);
    expect(codeOf(login)).toBe('VALIDATION_FAILED');
  });

  it('exists only when Stripe is the provider', async () => {
    const plain = createApp({
      ...testAppConfig,
      logger: captureLogger().logger,
      readinessChecks: [],
    });
    const { payload, header } = signedEvent({
      id: 'evt_y',
      type: 'customer.created',
      object: { id: 'cus_1' },
    });
    await request(plain)
      .post('/api/payments/stripe/webhook')
      .set('Content-Type', 'application/json')
      .set('Stripe-Signature', header)
      .send(payload)
      .expect(404);
  });
});

// Online payment for checkout orders (M3 design note; ADRs 0019 to 0021), with the
// simulated provider: opening the payment page at checkout, the demo page's buttons, and
// processPaymentEvent's guarantees: each event applied once, in any order, concurrently,
// and a payment that arrives too late refunded rather than lost.
import {
  checkoutResponseSchema,
  customerOrderSchema,
  orderSchema,
  ordersResponseSchema,
  problemDetailsSchema,
  productSchema,
  shopSchema,
  simulatedActionResponseSchema,
  simulatedSessionSchema,
  type Order,
  type StockMovementReason,
} from '@stockroom/shared';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import { Types } from 'mongoose';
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
import {
  paymentsFromSetting,
  processPaymentEvent,
} from '../src/modules/payments/payments.service.ts';
import {
  PaymentProviderError,
  type PaymentEvent,
  type PaymentProvider,
} from '../src/modules/payments/provider.ts';
import { SimulatedPaymentModel } from '../src/modules/payments/simulated/simulated-payment.model.ts';
import { createSimulatedProvider } from '../src/modules/payments/simulated/simulated-provider.ts';
import { UserModel } from '../src/modules/users/user.model.ts';
import { TEST_APP_ORIGIN, testAppConfig } from './helpers/app-config.ts';
import { captureLogger } from './helpers/capture-logger.ts';
import { startMongoReplicaSet } from './helpers/mongo.ts';
import { codeOf, orgFixtures, type TestUser } from './helpers/org-fixtures.ts';

const provider = createSimulatedProvider({ appOrigin: TEST_APP_ORIGIN });
const logs = captureLogger();
const app = createApp({
  ...testAppConfig,
  logger: logs.logger,
  readinessChecks: [],
  paymentProvider: provider,
});
const { user, api, createOrg } = orgFixtures(app);

let replSet: MongoMemoryReplSet;

const TENANT_MODELS = [
  ProductModel,
  VariantModel,
  StockMovementModel,
  OrderModel,
  CounterModel,
  PaymentEventModel,
  SimulatedPaymentModel,
];

beforeAll(async () => {
  replSet = await startMongoReplicaSet();
  await connectMongo(replSet.getUri('stockroom_payments_test'), captureLogger().logger);
  for (const m of [UserModel, SessionModel, OrganisationModel, MembershipModel]) {
    await m.syncIndexes();
  }
  for (const m of TENANT_MODELS) await m.syncIndexes();
});

afterAll(async () => {
  await disconnectMongo();
  await replSet.stop();
});

beforeEach(async () => {
  await UserModel.deleteMany({});
  await SessionModel.deleteMany({});
  await OrganisationModel.deleteMany({});
  await MembershipModel.deleteMany({});
  await AuditEventModel.deleteMany({});
  await unscoped('test clean-up across shops', async () => {
    // One by one: a loop over models of different types doesn't type-check.
    await ProductModel.deleteMany({});
    await VariantModel.deleteMany({});
    await StockMovementModel.deleteMany({});
    await OrderModel.deleteMany({});
    await CounterModel.deleteMany({});
    await PaymentEventModel.deleteMany({});
    await SimulatedPaymentModel.deleteMany({});
  });
});

// ---------------------------------------------------------------------------------------
// Fixtures

interface TestShop {
  owner: TestUser;
  orgId: string;
  slug: string;
  /** A variant id: 20 mugs at 12.50. */
  mug: string;
}

let shops = 0;

async function shop(): Promise<TestShop> {
  shops += 1;
  const owner = await user(`Owner${String(shops)}`);
  const orgId = await createOrg(owner, `Pay Shop ${String(shops)}`);
  await api(owner, 'patch', `/orgs/${orgId}`).send({ shopOpen: true }).expect(200);
  const org = await OrganisationModel.findById(orgId);
  if (org === null) throw new Error('No org');
  return { owner, orgId, slug: org.slug, mug: await item(owner, orgId, 'Mug', 'MUG', 1250, 20) };
}

async function item(
  owner: TestUser,
  orgId: string,
  name: string,
  sku: string,
  priceMinor: number,
  onHand: number,
): Promise<string> {
  const res = await api(owner, 'post', `/orgs/${orgId}/products`)
    .send({ name, status: 'active', variant: { sku, priceMinor, onHand } })
    .expect(201);
  const variant = productSchema.parse(res.body).variants[0];
  if (variant === undefined) throw new Error('No variant');
  return variant.id;
}

interface Placed {
  token: string;
  url: string;
  sessionId: string;
  orderId: string;
}

function checkout(s: TestShop, variantId: string, quantity = 2) {
  return api(undefined, 'post', `/shop/${s.slug}/checkout`).send({
    customer: { name: 'Ann Customer', email: 'ann@example.com' },
    lines: [{ variantId, quantity }],
  });
}

async function place(s: TestShop, quantity = 2): Promise<Placed> {
  const res = await checkout(s, s.mug, quantity).expect(201);
  const { token, payment } = checkoutResponseSchema.parse(res.body);
  if (payment === null) throw new Error('No payment page');
  const sessionId = payment.url.split('/').at(-1) ?? '';
  const orders = ordersResponseSchema.parse(
    (await api(s.owner, 'get', `/orgs/${s.orgId}/orders`).expect(200)).body,
  );
  return { token, url: payment.url, sessionId, orderId: orders.orders[0]?.id ?? '' };
}

async function staffOrder(s: TestShop, orderId: string): Promise<Order> {
  return orderSchema.parse(
    (await api(s.owner, 'get', `/orgs/${s.orgId}/orders/${orderId}`).expect(200)).body,
  );
}

async function stock(s: TestShop): Promise<{ onHand: number; reserved: number }> {
  const variant = await withTenant(s.orgId, () => VariantModel.findOne({ orgId: s.orgId }));
  if (variant === null) throw new Error('No variant');
  return { onHand: variant.onHand, reserved: variant.reserved };
}

function press(s: TestShop, placed: Placed, action: string) {
  return api(undefined, 'post', `/shop/${s.slug}/payments/simulated/${placed.sessionId}/${action}`);
}

function ref(s: TestShop, placed: Placed) {
  return { orgId: s.orgId, sessionId: placed.sessionId };
}

/** Pays at the "provider" without delivering the event: it is in the caller's hands. */
async function payQuietly(s: TestShop, placed: Placed): Promise<PaymentEvent> {
  const event = await provider.pay(ref(s, placed));
  if (event === null) throw new Error('Already paid');
  return event;
}

function deliver(event: PaymentEvent) {
  return processPaymentEvent(provider, event);
}

async function recordedEvents(s: TestShop) {
  return withTenant(s.orgId, () =>
    PaymentEventModel.find({ orgId: s.orgId }).sort({ receivedAt: 1, _id: 1 }).lean(),
  );
}

async function movements(s: TestShop, reason: StockMovementReason): Promise<number> {
  return withTenant(s.orgId, () => StockMovementModel.countDocuments({ orgId: s.orgId, reason }));
}

/** As if the 40-minute hold ran out (the payment page's own clock is left alone). */
async function holdRunsOut(): Promise<void> {
  await unscoped('test: let holds run out', () =>
    OrderModel.updateMany(
      { status: 'pending' },
      { $set: { holdUntil: new Date(Date.now() - 1000) } },
    ),
  );
}

// ---------------------------------------------------------------------------------------

describe('opening the payment page at checkout', () => {
  it('opens a page for the order, shows it to the customer, and holds stock 40 minutes', async () => {
    const s = await shop();
    const before = Date.now();
    const placed = await place(s);

    expect(placed.url).toMatch(
      new RegExp(`^${TEST_APP_ORIGIN}/shop/${s.slug}/pay/sim_cs_[0-9a-f]{32}$`),
    );
    const shopRes = await api(undefined, 'get', `/shop/${s.slug}`).expect(200);
    expect(shopSchema.parse(shopRes.body).payments).toEqual({ provider: 'simulated' });

    const lookup = await api(undefined, 'post', `/shop/${s.slug}/orders/lookup`)
      .send({ token: placed.token })
      .expect(200);
    const customer = customerOrderSchema.strict().parse(lookup.body);
    // The state and the page to pay on; no payment or refund ids.
    expect(customer.payment).toEqual({ provider: 'simulated', status: 'open', url: placed.url });

    const order = await staffOrder(s, placed.orderId);
    expect(order.payment).toEqual({
      provider: 'simulated',
      status: 'open',
      sessionId: placed.sessionId,
      paymentId: null,
      refundId: null,
    });
    const holdMs = Date.parse(order.holdUntil ?? '') - before;
    expect(holdMs).toBeGreaterThan(39 * 60_000);

    // The page closes 10 minutes before the hold does (ADR 0021).
    const page = simulatedSessionSchema.parse(
      (
        await api(
          undefined,
          'get',
          `/shop/${s.slug}/payments/simulated/${placed.sessionId}`,
        ).expect(200)
      ).body,
    );
    expect(page).toMatchObject({
      status: 'open',
      currency: 'USD',
      amountMinor: 2500,
      lines: [{ name: 'Mug', quantity: 2, amountMinor: 2500 }],
      returnUrl: `${TEST_APP_ORIGIN}/shop/${s.slug}/order/return`,
    });
    expect(Date.parse(order.holdUntil ?? '') - Date.parse(page.expiresAt)).toBeGreaterThan(
      9 * 60_000,
    );
  });

  it('refuses an order below the minimum charge, and releases its stock', async () => {
    const s = await shop();
    const sticker = await item(s.owner, s.orgId, 'Sticker', 'STICKER', 20, 5);
    const res = await checkout(s, sticker, 2).expect(422);
    expect(problemDetailsSchema.parse(res.body)).toMatchObject({
      code: 'AMOUNT_BELOW_MINIMUM',
      detail: expect.stringContaining('$0.50') as unknown,
    });
    const order = await unscoped('test: read the order', () => OrderModel.findOne().lean());
    expect(order?.status).toBe('cancelled');
    const variant = await unscoped('test: read the sticker', () =>
      VariantModel.findOne({ sku: 'STICKER' }).lean(),
    );
    expect(variant).toMatchObject({ onHand: 5, reserved: 0 });
  });

  it('cancels the order and releases its stock when the provider is down', async () => {
    const down: PaymentProvider = {
      ...provider,
      createCheckout: () =>
        Promise.reject(new PaymentProviderError('unavailable', 'connection refused')),
    };
    const downApp = createApp({
      ...testAppConfig,
      logger: captureLogger().logger,
      readinessChecks: [],
      paymentProvider: down,
    });
    const s = await shop();
    const res = await orgFixtures(downApp)
      .api(undefined, 'post', `/shop/${s.slug}/checkout`)
      .send({
        customer: { name: 'Ann', email: 'ann@example.com' },
        lines: [{ variantId: s.mug, quantity: 3 }],
      })
      .expect(502);
    expect(codeOf(res)).toBe('PAYMENT_PROVIDER_ERROR');
    expect(problemDetailsSchema.parse(res.body).detail).toContain('Nothing was charged');
    expect(await stock(s)).toEqual({ onHand: 20, reserved: 0 });
    // Not counted against the customer's unpaid orders: it isn't pending.
    const order = await unscoped('test: read the order', () => OrderModel.findOne().lean());
    expect(order).toMatchObject({ status: 'cancelled', payment: null });
  });
});

describe('the demo payment page', () => {
  it('Pay marks the order paid once, though every event is delivered twice', async () => {
    const s = await shop();
    const placed = await place(s);

    const res = await press(s, placed, 'pay').expect(200);
    expect(simulatedActionResponseSchema.parse(res.body)).toMatchObject({
      outcome: 'paid',
      session: { status: 'complete' },
    });

    const order = await staffOrder(s, placed.orderId);
    expect(order).toMatchObject({ status: 'paid', holdUntil: null });
    expect(order.payment).toMatchObject({
      status: 'paid',
      paymentId: expect.stringMatching(/^sim_pay_/) as unknown,
    });
    expect(order.history.at(-1)).toMatchObject({
      from: 'pending',
      to: 'paid',
      actor: null,
      reason: 'Paid online',
    });
    expect(await stock(s)).toEqual({ onHand: 18, reserved: 0 });
    expect(await movements(s, 'order_paid')).toBe(1);
    expect((await recordedEvents(s)).map((e) => [e.type, e.result])).toEqual([
      ['checkout.session.completed', 'applied'],
    ]);

    // Pressing Pay again changes nothing.
    await press(s, placed, 'pay').expect(200);
    expect(await stock(s)).toEqual({ onHand: 18, reserved: 0 });
    expect(await recordedEvents(s)).toHaveLength(1);

    const lookup = await api(undefined, 'post', `/shop/${s.slug}/orders/lookup`)
      .send({ token: placed.token })
      .expect(200);
    expect(customerOrderSchema.parse(lookup.body)).toMatchObject({
      status: 'paid',
      payment: { status: 'paid', url: null },
    });
  });

  it('Decline changes nothing; Cancel closes the page, cancels the order and frees the stock', async () => {
    const s = await shop();
    const placed = await place(s);

    const declined = await press(s, placed, 'decline').expect(200);
    expect(simulatedActionResponseSchema.parse(declined.body)).toMatchObject({
      outcome: 'declined',
      session: { status: 'open' },
    });
    expect((await staffOrder(s, placed.orderId)).status).toBe('pending');

    await press(s, placed, 'cancel').expect(200);
    const order = await staffOrder(s, placed.orderId);
    expect(order).toMatchObject({ status: 'cancelled', payment: { status: 'expired' } });
    expect(order.history.at(-1)?.reason).toBe('Payment window closed');
    expect(await stock(s)).toEqual({ onHand: 20, reserved: 0 });
    expect(await movements(s, 'order_expired')).toBe(1);

    const late = await press(s, placed, 'pay').expect(409);
    expect(codeOf(late)).toBe('PAYMENT_WINDOW_CLOSED');
    expect(codeOf(await press(s, placed, 'decline').expect(409))).toBe('PAYMENT_WINDOW_CLOSED');
  });

  it("answers 404 for an unknown session, an unknown action, or another shop's session", async () => {
    const s = await shop();
    const other = await shop();
    const placed = await place(s);
    await api(
      undefined,
      'get',
      `/shop/${s.slug}/payments/simulated/sim_cs_${'0'.repeat(32)}`,
    ).expect(404);
    await api(undefined, 'get', `/shop/${s.slug}/payments/simulated/not-a-session`).expect(404);
    await press(s, placed, 'refund').expect(404);
    await api(
      undefined,
      'post',
      `/shop/${other.slug}/payments/simulated/${placed.sessionId}/pay`,
    ).expect(404);
    expect((await staffOrder(s, placed.orderId)).status).toBe('pending');
  });
});

describe('processing events (ADR 0020)', () => {
  it('applies an event delivered many times at once exactly once', async () => {
    const s = await shop();
    const placed = await place(s);
    const event = await payQuietly(s, placed);

    const results = await Promise.all(Array.from({ length: 6 }, () => deliver(event)));
    expect(results.filter((r) => r === 'applied')).toHaveLength(1);
    expect(results.filter((r) => r === 'duplicate')).toHaveLength(5);
    expect(await stock(s)).toEqual({ onHand: 18, reserved: 0 });
    expect(await movements(s, 'order_paid')).toBe(1);
    expect(await recordedEvents(s)).toHaveLength(1);
  });

  it('decides from the session, so a stale event arriving late changes nothing', async () => {
    // Paid, then a stale "expired" for the same session: the session is complete.
    const s = await shop();
    const paid = await place(s);
    await deliver(await payQuietly(s, paid));
    const stale: PaymentEvent = {
      id: 'evt_stale_expired',
      type: 'checkout.expired',
      providerType: 'checkout.session.expired',
      objectId: paid.sessionId,
      orgId: s.orgId,
    };
    expect(await deliver(stale)).toBe('no_change');
    expect((await staffOrder(s, paid.orderId)).status).toBe('paid');

    // Expired, then a stale "completed": the session is expired, never paid.
    const expired = await place(s);
    const cancel = await provider.cancel(ref(s, expired));
    if (cancel === null) throw new Error('Not cancelled');
    expect(await deliver(cancel)).toBe('applied');
    const staleCompleted: PaymentEvent = {
      ...cancel,
      id: 'evt_stale_completed',
      type: 'checkout.completed',
      providerType: 'checkout.session.completed',
    };
    expect(await deliver(staleCompleted)).toBe('no_change');
    expect((await staffOrder(s, expired.orderId)).status).toBe('cancelled');
    expect(await stock(s)).toEqual({ onHand: 18, reserved: 0 });
  });

  it("pays an order whose hold time has passed but which hasn't been released yet", async () => {
    const s = await shop();
    const placed = await place(s);
    const event = await payQuietly(s, placed);
    await holdRunsOut(); // nothing has released it yet: its stock is still reserved
    expect(await deliver(event)).toBe('applied');
    expect((await staffOrder(s, placed.orderId)).status).toBe('paid');
  });

  it('refunds a payment that arrives after the order was cancelled, once (ADR 0021)', async () => {
    const s = await shop();
    const placed = await place(s);
    // The hold runs out and is released (here by the customer looking at the order),
    // while the customer is still on the payment page.
    await holdRunsOut();
    await api(undefined, 'post', `/shop/${s.slug}/orders/lookup`)
      .send({ token: placed.token })
      .expect(200);
    expect((await staffOrder(s, placed.orderId)).payment?.status).toBe('expired');

    const event = await payQuietly(s, placed);
    const results = await Promise.all([deliver(event), deliver(event)]);
    expect(results.sort()).toEqual(['duplicate', 'late_refunded']);

    const order = await staffOrder(s, placed.orderId);
    expect(order.status).toBe('cancelled');
    expect(order.payment).toMatchObject({
      status: 'late_refunded',
      paymentId: expect.stringMatching(/^sim_pay_/) as unknown,
      refundId: expect.stringMatching(/^sim_re_/) as unknown,
    });
    // One refund, for the whole amount, however often the event came.
    const session = await provider.findSession(ref(s, placed));
    expect(session?.refunds.map((r) => [r.amountMinor, r.status])).toEqual([[2500, 'succeeded']]);
    expect(await stock(s)).toEqual({ onHand: 20, reserved: 0 });

    // A later event about the same session finds nothing more to do.
    expect(await deliver({ ...event, id: 'evt_again' })).toBe('no_change');
    const audit = await AuditEventModel.findOne({ action: 'payment.late_refunded' }).lean();
    expect(audit).toMatchObject({
      orgId: new Types.ObjectId(s.orgId),
      meta: { amountMinor: 2500 },
    });
    const lookup = await api(undefined, 'post', `/shop/${s.slug}/orders/lookup`)
      .send({ token: placed.token })
      .expect(200);
    expect(customerOrderSchema.parse(lookup.body).payment).toMatchObject({
      status: 'late_refunded',
    });
  });

  it('records events it does not act on, and skips ones that are not ours', async () => {
    const s = await shop();
    const other = await shop();
    const placed = await place(other);

    expect(
      await deliver({
        id: 'evt_x',
        type: 'other',
        providerType: 'charge.succeeded',
        objectId: null,
        orgId: null,
      }),
    ).toBe('not_ours');
    expect(
      await deliver({
        id: 'evt_y',
        type: 'other',
        providerType: 'customer.created',
        objectId: null,
        orgId: s.orgId,
      }),
    ).toBe('ignored');
    // Another shop's session named with this shop's id: not found for this shop.
    expect(
      await deliver({
        id: 'evt_z',
        type: 'checkout.completed',
        providerType: 'checkout.session.completed',
        objectId: placed.sessionId,
        orgId: s.orgId,
      }),
    ).toBe('unknown_order');
    expect((await recordedEvents(s)).map((e) => e.result)).toEqual(['ignored', 'unknown_order']);
    expect((await staffOrder(other, placed.orderId)).status).toBe('pending');
  });
});

describe('staff and orders paid online', () => {
  it("can't mark one paid by hand; a refund goes back through the provider", async () => {
    const s = await shop();
    const placed = await place(s);
    const transition = (to: string) =>
      api(s.owner, 'post', `/orgs/${s.orgId}/orders/${placed.orderId}/transitions`).send({ to });

    const paid = await transition('paid').expect(409);
    expect(problemDetailsSchema.parse(paid.body).detail).toContain('paid online');

    await press(s, placed, 'pay').expect(200);
    await transition('fulfilled').expect(200);
    // The demo's refunds succeed at once, like most card refunds.
    const refunded = orderSchema.parse((await transition('refunded').expect(200)).body);
    expect(refunded).toMatchObject({ status: 'refunded', payment: { status: 'refunded' } });
    const refund = await provider.getRefund({
      orgId: s.orgId,
      refundId: refunded.payment?.refundId ?? '',
    });
    expect(refund).toMatchObject({
      status: 'succeeded',
      amountMinor: refunded.totalMinor,
      metadata: { orgId: s.orgId, orderId: placed.orderId },
    });
  });

  it('cancelling closes the payment page first, so it can no longer be paid', async () => {
    const s = await shop();
    const placed = await place(s);
    await api(s.owner, 'post', `/orgs/${s.orgId}/orders/${placed.orderId}/transitions`)
      .send({ to: 'cancelled', reason: 'Customer called' })
      .expect(200);
    const order = await staffOrder(s, placed.orderId);
    expect(order).toMatchObject({ status: 'cancelled', payment: { status: 'expired' } });
    expect((await provider.findSession(ref(s, placed)))?.status).toBe('expired');
    expect(codeOf(await press(s, placed, 'pay').expect(409))).toBe('PAYMENT_WINDOW_CLOSED');
  });

  it('refuses to cancel an order paid a moment ago whose event is still on its way', async () => {
    const s = await shop();
    const placed = await place(s);
    const event = await payQuietly(s, placed);

    const res = await api(s.owner, 'post', `/orgs/${s.orgId}/orders/${placed.orderId}/transitions`)
      .send({ to: 'cancelled' })
      .expect(409);
    expect(codeOf(res)).toBe('PAYMENT_IN_PROGRESS');
    expect(await deliver(event)).toBe('applied');
    expect((await staffOrder(s, placed.orderId)).status).toBe('paid');
  });
});

describe('the setting', () => {
  it('builds the provider for "simulated", and logs why payments are off otherwise', () => {
    const captured = captureLogger();
    const options = { appOrigin: TEST_APP_ORIGIN, logger: captured.logger };
    expect(paymentsFromSetting({ status: 'on', provider: 'simulated' }, options)?.name).toBe(
      'simulated',
    );
    expect(paymentsFromSetting({ status: 'off' }, options)).toBeNull();
    expect(
      paymentsFromSetting(
        { status: 'misconfigured', problems: ['PAYMENTS_PROVIDER: bad'] },
        options,
      ),
    ).toBeNull();
    expect(JSON.stringify(captured.lines)).toContain('PAYMENTS_PROVIDER is invalid');
  });
});

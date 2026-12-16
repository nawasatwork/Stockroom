// Orders: placing with reservations, the state machine, expiry and the races they must
// survive (ADR 0016, ADR 0017). Against a real MongoDB replica set, because the guarantees
// come from its transactions and conditional updates. The routes come in PR 7 and 8, so
// these call the service directly, inside the shop's tenant context.
import {
  ErrorCode,
  HOLD_MINUTES,
  MAX_MONEY_MINOR,
  type Order,
  type OrderTransitionRequest,
  type Product,
  type Role,
} from '@stockroom/shared';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import { connectMongo, disconnectMongo } from '../src/db/mongo.ts';
import { AppError } from '../src/lib/errors.ts';
import { unscoped, withTenant } from '../src/lib/tenant-context.ts';
import { AuditEventModel } from '../src/modules/audit/audit.model.ts';
import {
  archiveVariant,
  addVariant,
  createProduct,
  updateProduct,
  updateVariant,
} from '../src/modules/catalogue/catalogue.service.ts';
import { ProductModel } from '../src/modules/catalogue/product.model.ts';
import { StockMovementModel } from '../src/modules/catalogue/stock-movement.model.ts';
import { VariantModel } from '../src/modules/catalogue/variant.model.ts';
import { CounterModel } from '../src/modules/orders/counter.model.ts';
import { OrderModel } from '../src/modules/orders/order.model.ts';
import {
  getOrder,
  placeOrder,
  releaseExpiredHolds,
  releaseExpiredHoldsEverywhere,
  transitionOrder,
  type PlaceOrderInput,
} from '../src/modules/orders/orders.service.ts';
import { OrganisationModel } from '../src/modules/orgs/organisation.model.ts';
import { UserModel } from '../src/modules/users/user.model.ts';
import { captureLogger } from './helpers/capture-logger.ts';
import { startMongoReplicaSet } from './helpers/mongo.ts';
import { describeTenantScopedModel, type ScopedModel } from './helpers/tenant-scoped-suite.ts';

let replSet: MongoMemoryReplSet;

beforeAll(async () => {
  replSet = await startMongoReplicaSet();
  await connectMongo(replSet.getUri('stockroom_orders_test'), captureLogger().logger);
  for (const m of [UserModel, OrganisationModel, ProductModel, VariantModel]) await m.syncIndexes();
  for (const m of [StockMovementModel, OrderModel, CounterModel]) await m.syncIndexes();
});

afterAll(async () => {
  await disconnectMongo();
  await replSet.stop();
});

beforeEach(async () => {
  await UserModel.deleteMany({});
  await OrganisationModel.deleteMany({});
  await AuditEventModel.deleteMany({});
  await unscoped('test clean-up across shops', async () => {
    await ProductModel.deleteMany({});
    await VariantModel.deleteMany({});
    await StockMovementModel.deleteMany({});
    await OrderModel.deleteMany({});
    await CounterModel.deleteMany({});
  });
});

describeTenantScopedModel(OrderModel as unknown as ScopedModel, () => ({
  number: Math.floor(Math.random() * 1e9),
  source: 'staff',
  status: 'pending',
  customer: { name: 'Ann' },
  currency: 'USD',
  lines: [],
  totalMinor: 0,
}));
describeTenantScopedModel(CounterModel as unknown as ScopedModel, () => ({ name: 'order' }));

// ---------------------------------------------------------------------------------------
// Fixtures: written straight to the database (no sign-in needed to call the service)

interface Shop {
  orgId: Types.ObjectId;
  ownerId: string;
  /** Acting as a member with this role. */
  as(role: Role): { orgId: Types.ObjectId; userId: string; role: Role };
}

let names = 0;

async function person(name: string): Promise<string> {
  names += 1;
  const user = await UserModel.create({
    email: `${name.toLowerCase()}${String(names)}@shop.example`,
    name,
    passwordHash: 'not used in these tests',
  });
  return user._id.toString();
}

async function shop(name = 'Corner Shop'): Promise<Shop> {
  const ownerId = await person('Olivia');
  const staffId = await person('Sam');
  const org = await OrganisationModel.create({
    name,
    slug: `shop-${new Types.ObjectId().toString()}`,
    createdBy: ownerId,
    currency: 'EUR',
  });
  return {
    orgId: org._id,
    ownerId,
    as: (role) => ({ orgId: org._id, userId: role === 'staff' ? staffId : ownerId, role }),
  };
}

function inShop<T>(s: Shop, fn: () => Promise<T>): Promise<T> {
  return withTenant(s.orgId, fn);
}

/** An active product with one variant; returns that variant's id. */
async function item(
  s: Shop,
  sku: string,
  {
    onHand = 10,
    priceMinor = 500,
    status = 'active',
  }: { onHand?: number; priceMinor?: number; status?: Product['status'] } = {},
): Promise<string> {
  const product = await inShop(s, () =>
    createProduct(
      { orgId: s.orgId, userId: s.ownerId },
      { name: `Item ${sku}`, status, variant: { sku, priceMinor, onHand } },
    ),
  );
  const variant = product.variants[0];
  if (variant === undefined) throw new Error('No variant');
  return variant.id;
}

function order(
  s: Shop,
  lines: [variantId: string, quantity: number][],
  { source = 'staff', at = new Date() }: { source?: PlaceOrderInput['source']; at?: Date } = {},
): Promise<Order> {
  return inShop(s, () =>
    placeOrder(
      s.orgId,
      {
        source,
        customer: { name: 'Ann Customer', email: 'ann@example.com' },
        lines: lines.map(([variantId, quantity]) => ({ variantId, quantity })),
      },
      source === 'staff' ? { userId: s.ownerId } : null,
      at,
    ),
  );
}

function transition(
  s: Shop,
  orderId: string,
  request: OrderTransitionRequest,
  { role = 'owner', at = new Date() }: { role?: Role; at?: Date } = {},
): Promise<Order> {
  return inShop(s, () => transitionOrder(s.as(role), orderId, request, at));
}

async function stock(s: Shop, variantId: string) {
  const v = await inShop(s, () => VariantModel.findOne({ orgId: s.orgId, _id: variantId }));
  if (v === null) throw new Error('No such variant');
  return { onHand: v.onHand, reserved: v.reserved };
}

/** The ledger must always add up to the variant's numbers (ADR 0016). */
async function expectLedgerMatches(s: Shop, variantId: string): Promise<void> {
  const movements = await inShop(s, () =>
    StockMovementModel.find({ orgId: s.orgId, variantId: new Types.ObjectId(variantId) }),
  );
  const sum = movements.reduce(
    (acc, m) => ({ onHand: acc.onHand + m.onHandDelta, reserved: acc.reserved + m.reservedDelta }),
    { onHand: 0, reserved: 0 },
  );
  expect(sum).toEqual(await stock(s, variantId));
}

async function ledgerReasons(s: Shop, orderId: string): Promise<string[]> {
  const movements = await inShop(s, () =>
    StockMovementModel.find({ orgId: s.orgId, orderId: new Types.ObjectId(orderId) }).sort({
      _id: 1,
    }),
  );
  return movements.map((m) => m.reason);
}

/** The AppError a promise rejects with. */
async function failure(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppError) return error;
    throw error;
  }
  throw new Error('Expected the call to fail');
}

const MINUTE = 60_000;

// ---------------------------------------------------------------------------------------

describe('placing an order', () => {
  it('reserves the stock, snapshots the lines, numbers the order and writes the ledger', async () => {
    const s = await shop();
    const mug = await item(s, 'MUG', { onHand: 10, priceMinor: 1250 });
    const tee = await item(s, 'TEE', { onHand: 4, priceMinor: 1999 });
    const at = new Date('2026-12-12T10:00:00Z');

    const placed = await order(
      s,
      [
        [mug, 2],
        [tee, 1],
      ],
      { at },
    );

    expect(placed).toMatchObject({
      number: 1001,
      source: 'staff',
      status: 'pending',
      currency: 'EUR',
      customer: { name: 'Ann Customer', email: 'ann@example.com' },
      totalMinor: 2 * 1250 + 1999,
      holdUntil: '2026-12-19T10:00:00.000Z',
    });
    expect(placed.lines).toEqual([
      expect.objectContaining({
        sku: 'MUG',
        name: 'Item MUG',
        unitPriceMinor: 1250,
        quantity: 2,
        lineTotalMinor: 2500,
      }),
      expect.objectContaining({
        sku: 'TEE',
        unitPriceMinor: 1999,
        quantity: 1,
        lineTotalMinor: 1999,
      }),
    ]);
    expect(placed.history).toEqual([
      {
        from: null,
        to: 'pending',
        at: at.toISOString(),
        actor: { id: s.ownerId, name: 'Olivia' },
        reason: '',
      },
    ]);
    expect(await stock(s, mug)).toEqual({ onHand: 10, reserved: 2 });
    expect(await stock(s, tee)).toEqual({ onHand: 4, reserved: 1 });
    expect(await ledgerReasons(s, placed.id)).toEqual(['order_placed', 'order_placed']);
    await expectLedgerMatches(s, mug);

    expect((await order(s, [[mug, 1]])).number).toBe(1002);
  });

  it('holds a public checkout for 40 minutes, with no member as its author', async () => {
    const s = await shop();
    const mug = await item(s, 'MUG');
    const at = new Date('2026-12-12T10:00:00Z');
    const placed = await order(s, [[mug, 1]], { source: 'checkout', at });
    // The 30-minute payment window plus a 10-minute margin (ADR 0021).
    expect(placed.holdUntil).toBe('2026-12-12T10:40:00.000Z');
    expect(placed.history[0]?.actor).toBeNull();
  });

  it('numbers each shop on its own', async () => {
    const a = await shop('A');
    const b = await shop('B');
    expect((await order(a, [[await item(a, 'X'), 1]])).number).toBe(1001);
    expect((await order(b, [[await item(b, 'X'), 1]])).number).toBe(1001);
  });

  it('keeps the price it was placed at when the catalogue changes later', async () => {
    const s = await shop();
    const mug = await item(s, 'MUG', { priceMinor: 1000 });
    const placed = await order(s, [[mug, 1]]);
    const product = await inShop(s, () => VariantModel.findOne({ orgId: s.orgId, _id: mug }));
    await inShop(s, () =>
      updateVariant({ orgId: s.orgId, userId: s.ownerId }, String(product?.productId), mug, {
        priceMinor: 2000,
        sku: 'MUG-NEW',
      }),
    );
    const read = await inShop(s, () => getOrder(s.orgId, placed.id));
    expect(read.lines[0]).toMatchObject({ sku: 'MUG', unitPriceMinor: 1000 });
    expect(read.totalMinor).toBe(1000);
  });

  it('audits the order without the customer details', async () => {
    const s = await shop();
    const placed = await order(s, [[await item(s, 'MUG'), 3]]);
    const events = await AuditEventModel.find({ action: 'order.placed' });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      targetId: placed.id,
      meta: { number: 1001, source: 'staff', lines: 1 },
    });
    expect(JSON.stringify(events[0]?.meta)).not.toContain('ann');
  });

  it('reserves all lines or none, and names every line that ran short', async () => {
    const s = await shop();
    const mug = await item(s, 'MUG', { onHand: 5 });
    const tee = await item(s, 'TEE', { onHand: 1 });
    const cap = await item(s, 'CAP', { onHand: 0 });

    const error = await failure(
      order(s, [
        [mug, 2],
        [tee, 3],
        [cap, 1],
      ]),
    );
    expect(error).toMatchObject({ status: 409, code: ErrorCode.OUT_OF_STOCK });
    expect(error.detail).toContain('TEE, CAP');
    expect(error.errors).toEqual([
      { path: 'lines.1.quantity', message: 'Only 1 available' },
      { path: 'lines.2.quantity', message: 'CAP is sold out' },
    ]);
    // MUG had enough, but its reservation was rolled back with the rest.
    expect(await stock(s, mug)).toEqual({ onHand: 5, reserved: 0 });
    expect(await inShop(s, () => OrderModel.countDocuments({ orgId: s.orgId }))).toBe(0);
    // The failed order didn't use up a number.
    expect((await order(s, [[mug, 1]])).number).toBe(1001);
  });

  it('counts stock held by other pending orders as unavailable', async () => {
    const s = await shop();
    const mug = await item(s, 'MUG', { onHand: 3 });
    await order(s, [[mug, 2]]);
    const error = await failure(order(s, [[mug, 2]]));
    expect(error.errors).toEqual([{ path: 'lines.0.quantity', message: 'Only 1 available' }]);
  });

  it('refuses what is not for sale: unknown, archived, and drafts in a public checkout', async () => {
    const s = await shop();
    const draft = await item(s, 'DRAFT', { status: 'draft' });
    const retired = await item(s, 'OLD');
    const kept = await item(s, 'KEPT');
    const owner = { orgId: s.orgId, userId: s.ownerId };
    const retiredProduct = await inShop(s, () =>
      VariantModel.findOne({ orgId: s.orgId, _id: retired }),
    );
    await inShop(s, () =>
      addVariant(owner, String(retiredProduct?.productId), { sku: 'OLD-2', priceMinor: 1 }),
    );
    await inShop(s, () => archiveVariant(owner, String(retiredProduct?.productId), retired));
    const keptProduct = await inShop(s, () => VariantModel.findOne({ orgId: s.orgId, _id: kept }));
    await inShop(s, () =>
      updateProduct(owner, String(keptProduct?.productId), { status: 'archived' }, null),
    );

    const error = await failure(
      order(
        s,
        [
          [new Types.ObjectId().toString(), 1],
          [retired, 1],
          [kept, 1],
          [draft, 1],
        ],
        { source: 'checkout' },
      ),
    );
    expect(error).toMatchObject({ status: 400, code: ErrorCode.VALIDATION_FAILED });
    expect(error.errors).toEqual([
      { path: 'lines.0.variantId', message: 'No such product' },
      { path: 'lines.1.variantId', message: 'OLD is not for sale' },
      { path: 'lines.2.variantId', message: 'KEPT is not for sale' },
      { path: 'lines.3.variantId', message: 'DRAFT is not for sale' },
    ]);
    // Staff may sell a draft (not listed online yet).
    expect((await order(s, [[draft, 1]])).status).toBe('pending');
  });

  it("can't order another shop's variant", async () => {
    const mine = await shop('Mine');
    const theirs = await shop('Theirs');
    const their = await item(theirs, 'THEIRS');
    const error = await failure(order(mine, [[their, 1]]));
    expect(error.errors).toEqual([{ path: 'lines.0.variantId', message: 'No such product' }]);
    expect(await stock(theirs, their)).toEqual({ onHand: 10, reserved: 0 });
  });

  it('refuses a total over the money limit, and malformed requests', async () => {
    const s = await shop();
    const gold = await item(s, 'GOLD', { priceMinor: MAX_MONEY_MINOR });
    expect((await failure(order(s, [[gold, 2]]))).errors).toEqual([
      { path: 'lines', message: 'Order total is too large' },
    ]);
    await expect(order(s, [])).rejects.toThrow(ZodError);
    await expect(
      order(s, [
        [gold, 1],
        [gold, 1],
      ]),
    ).rejects.toThrow(ZodError);
  });
});

describe('changing an order (ADR 0017)', () => {
  async function pendingOrder(s: Shop, onHand = 5, quantity = 2) {
    const mug = await item(s, 'MUG', { onHand });
    return { mug, placed: await order(s, [[mug, quantity]]) };
  }

  it('pending → paid sells the reserved units', async () => {
    const s = await shop();
    const { mug, placed } = await pendingOrder(s);
    const paid = await transition(
      s,
      placed.id,
      { to: 'paid', reason: 'Bank transfer' },
      { role: 'staff' },
    );
    expect(paid).toMatchObject({ status: 'paid', holdUntil: null });
    expect(paid.history.at(-1)).toMatchObject({
      from: 'pending',
      to: 'paid',
      actor: { name: 'Sam' },
      reason: 'Bank transfer',
    });
    expect(await stock(s, mug)).toEqual({ onHand: 3, reserved: 0 });
    expect(await ledgerReasons(s, placed.id)).toEqual(['order_placed', 'order_paid']);
    await expectLedgerMatches(s, mug);
  });

  it('pending → cancelled releases the reservation', async () => {
    const s = await shop();
    const { mug, placed } = await pendingOrder(s);
    await transition(s, placed.id, { to: 'cancelled', reason: 'Changed their mind' });
    expect(await stock(s, mug)).toEqual({ onHand: 5, reserved: 0 });
    expect(await ledgerReasons(s, placed.id)).toEqual(['order_placed', 'order_cancelled']);
    await expectLedgerMatches(s, mug);
  });

  it('paid → refunded puts the goods back; after fulfilment a refund leaves stock alone', async () => {
    const s = await shop();
    const first = await pendingOrder(s, 10, 2);
    await transition(s, first.placed.id, { to: 'paid' });
    await transition(s, first.placed.id, { to: 'refunded' });
    expect(await stock(s, first.mug)).toEqual({ onHand: 10, reserved: 0 });

    const second = await order(s, [[first.mug, 3]]);
    await transition(s, second.id, { to: 'paid' });
    await transition(s, second.id, { to: 'fulfilled' }, { role: 'staff' });
    await transition(s, second.id, { to: 'refunded' });
    expect(await stock(s, first.mug)).toEqual({ onHand: 7, reserved: 0 });
    expect(await ledgerReasons(s, second.id)).toEqual(['order_placed', 'order_paid']);
    await expectLedgerMatches(s, first.mug);
  });

  it('refuses transitions that are not in the table, and changes nothing', async () => {
    const s = await shop();
    const { mug, placed } = await pendingOrder(s);
    expect(await failure(transition(s, placed.id, { to: 'fulfilled' }))).toMatchObject({
      status: 409,
      code: ErrorCode.INVALID_TRANSITION,
      detail: "Order #1001 is pending: it can't be marked fulfilled.",
    });
    await transition(s, placed.id, { to: 'cancelled' });
    for (const to of ['paid', 'pending', 'cancelled', 'refunded'] as const) {
      expect((await failure(transition(s, placed.id, { to }))).code).toBe(
        ErrorCode.INVALID_TRANSITION,
      );
    }
    expect(await stock(s, mug)).toEqual({ onHand: 5, reserved: 0 });
    await expectLedgerMatches(s, mug);
  });

  it('lets staff mark paid and fulfilled, but not cancel or refund', async () => {
    const s = await shop();
    const { placed } = await pendingOrder(s);
    expect(
      await failure(transition(s, placed.id, { to: 'cancelled' }, { role: 'staff' })),
    ).toMatchObject({
      status: 403,
      code: ErrorCode.FORBIDDEN,
    });
    await transition(s, placed.id, { to: 'paid' }, { role: 'staff' });
    expect(
      (await failure(transition(s, placed.id, { to: 'refunded' }, { role: 'staff' }))).code,
    ).toBe(ErrorCode.FORBIDDEN);
    await transition(s, placed.id, { to: 'refunded' }, { role: 'admin' });
  });

  it('audits each change', async () => {
    const s = await shop();
    const { placed } = await pendingOrder(s);
    await transition(s, placed.id, { to: 'paid', reason: 'Cash' }, { role: 'staff' });
    const event = await AuditEventModel.findOne({ action: 'order.status_changed' });
    expect(event).toMatchObject({
      targetId: placed.id,
      meta: { number: 1001, from: 'pending', to: 'paid', reason: 'Cash' },
    });
  });

  it("is a 404 for an unknown order or another shop's", async () => {
    const s = await shop('Mine');
    const other = await shop('Theirs');
    const { placed } = await pendingOrder(other);
    expect((await failure(transition(s, placed.id, { to: 'paid' }))).status).toBe(404);
    expect((await failure(transition(s, 'not-an-id', { to: 'paid' }))).status).toBe(404);
    expect((await failure(inShop(s, () => getOrder(s.orgId, placed.id)))).status).toBe(404);
  });
});

describe('expired holds (ADR 0016)', () => {
  const placedAt = new Date('2026-12-12T10:00:00Z');
  const afterHold = new Date(placedAt.getTime() + (HOLD_MINUTES.checkout + 1) * MINUTE);

  async function abandonedCheckout(s: Shop) {
    const mug = await item(s, 'MUG', { onHand: 1 });
    return { mug, placed: await order(s, [[mug, 1]], { source: 'checkout', at: placedAt }) };
  }

  it('releases an expired order: cancelled by the system, stock back, ledger says expired', async () => {
    const s = await shop();
    const { mug, placed } = await abandonedCheckout(s);
    expect(
      await inShop(s, () =>
        releaseExpiredHolds(
          s.orgId,
          new Date(placedAt.getTime() + (HOLD_MINUTES.checkout - 1) * MINUTE),
        ),
      ),
    ).toBe(0);
    expect(await inShop(s, () => releaseExpiredHolds(s.orgId, afterHold))).toBe(1);

    const read = await inShop(s, () => getOrder(s.orgId, placed.id, afterHold));
    expect(read).toMatchObject({ status: 'cancelled', holdUntil: null });
    expect(read.history.at(-1)).toMatchObject({
      from: 'pending',
      to: 'cancelled',
      actor: null,
      reason: 'Hold expired',
    });
    expect(await stock(s, mug)).toEqual({ onHand: 1, reserved: 0 });
    expect(await ledgerReasons(s, placed.id)).toEqual(['order_placed', 'order_expired']);
    await expectLedgerMatches(s, mug);
  });

  it('a new order for the same item releases the abandoned one first', async () => {
    const s = await shop();
    const { mug, placed } = await abandonedCheckout(s);
    expect(
      (await failure(order(s, [[mug, 1]], { at: new Date(placedAt.getTime() + 5 * MINUTE) }))).code,
    ).toBe(ErrorCode.OUT_OF_STOCK);
    const next = await order(s, [[mug, 1]], { at: afterHold });
    expect(next.status).toBe('pending');
    expect((await inShop(s, () => getOrder(s.orgId, placed.id, afterHold))).status).toBe(
      'cancelled',
    );
    expect(await stock(s, mug)).toEqual({ onHand: 1, reserved: 1 });
  });

  it('reading an order releases expired holds, so what staff see is current', async () => {
    const s = await shop();
    const { placed } = await abandonedCheckout(s);
    expect((await inShop(s, () => getOrder(s.orgId, placed.id, afterHold))).status).toBe(
      'cancelled',
    );
  });

  it("can't mark an expired order paid: it is released instead", async () => {
    const s = await shop();
    const { mug, placed } = await abandonedCheckout(s);
    const error = await failure(transition(s, placed.id, { to: 'paid' }, { at: afterHold }));
    expect(error.code).toBe(ErrorCode.INVALID_TRANSITION);
    expect(error.detail).toContain('hold ran out');
    expect(await stock(s, mug)).toEqual({ onHand: 1, reserved: 0 });
    expect(await ledgerReasons(s, placed.id)).toEqual(['order_placed', 'order_expired']);
  });

  it('the scheduled backstop releases every shop', async () => {
    const a = await shop('A');
    const b = await shop('B');
    await abandonedCheckout(a);
    await abandonedCheckout(b);
    expect(await releaseExpiredHoldsEverywhere(afterHold)).toBe(2);
    expect(await releaseExpiredHoldsEverywhere(afterHold)).toBe(0);
  });
});

describe('races (ADR 0016 §7, ADR 0017 §3)', () => {
  it('50 checkouts for the last unit: exactly one wins', async () => {
    const s = await shop();
    const last = await item(s, 'LAST', { onHand: 1 });

    const results = await Promise.allSettled(
      Array.from({ length: 50 }, () => order(s, [[last, 1]], { source: 'checkout' })),
    );

    const won = results.filter((r) => r.status === 'fulfilled');
    const lost = results.flatMap((r) => (r.status === 'rejected' ? [r.reason as unknown] : []));
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(49);
    expect(lost.every((e) => e instanceof AppError && e.code === ErrorCode.OUT_OF_STOCK)).toBe(
      true,
    );
    expect(await stock(s, last)).toEqual({ onHand: 1, reserved: 1 });
    expect(await inShop(s, () => OrderModel.countDocuments({ orgId: s.orgId }))).toBe(1);
    await expectLedgerMatches(s, last);
  }, 60_000);

  it('overlapping multi-line orders, in either line order: stock is never oversold', async () => {
    const s = await shop();
    const a = await item(s, 'A', { onHand: 3 });
    const b = await item(s, 'B', { onHand: 3 });

    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) =>
        order(
          s,
          i % 2 === 0
            ? [
                [a, 1],
                [b, 1],
              ]
            : [
                [b, 1],
                [a, 1],
              ],
          { source: 'checkout' },
        ),
      ),
    );

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    expect(await stock(s, a)).toEqual({ onHand: 3, reserved: 3 });
    expect(await stock(s, b)).toEqual({ onHand: 3, reserved: 3 });
    const numbers = (await inShop(s, () => OrderModel.find({ orgId: s.orgId }))).map(
      (o) => o.number,
    );
    expect(numbers.sort()).toEqual([1001, 1002, 1003]);
    await expectLedgerMatches(s, a);
    await expectLedgerMatches(s, b);
  }, 60_000);

  it('paying and cancelling at once: one wins, and stock matches whichever did', async () => {
    const s = await shop();
    const mug = await item(s, 'MUG', { onHand: 5 });
    const placed = await order(s, [[mug, 2]]);

    const results = await Promise.allSettled([
      transition(s, placed.id, { to: 'paid' }),
      transition(s, placed.id, { to: 'cancelled' }),
      transition(s, placed.id, { to: 'paid' }),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const final = await inShop(s, () => getOrder(s.orgId, placed.id));
    expect(await stock(s, mug)).toEqual(
      final.status === 'paid' ? { onHand: 3, reserved: 0 } : { onHand: 5, reserved: 0 },
    );
    expect(final.history).toHaveLength(2);
    await expectLedgerMatches(s, mug);
  }, 60_000);

  it('fulfilling and refunding at once: one wins, even where no stock guard would notice', async () => {
    // paid → fulfilled moves no stock, so only the order's own status condition stops
    // both changes from applying.
    const s = await shop();
    const mug = await item(s, 'MUG', { onHand: 5 });
    const placed = await order(s, [[mug, 1]]);
    await transition(s, placed.id, { to: 'paid' });

    const results = await Promise.allSettled([
      transition(s, placed.id, { to: 'fulfilled' }),
      transition(s, placed.id, { to: 'refunded' }),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const final = await inShop(s, () => getOrder(s.orgId, placed.id));
    expect(final.history.map((h) => h.to)).toEqual(['pending', 'paid', final.status]);
    expect(await stock(s, mug)).toEqual({
      onHand: final.status === 'refunded' ? 5 : 4,
      reserved: 0,
    });
    await expectLedgerMatches(s, mug);
  }, 60_000);

  it('two releases of the same expired order: it is released once', async () => {
    const s = await shop();
    const mug = await item(s, 'MUG', { onHand: 2 });
    const at = new Date('2026-12-12T10:00:00Z');
    const placed = await order(s, [[mug, 2]], { source: 'checkout', at });
    const later = new Date(at.getTime() + 60 * MINUTE);

    const released = await Promise.all([
      inShop(s, () => releaseExpiredHolds(s.orgId, later)),
      inShop(s, () => releaseExpiredHolds(s.orgId, later)),
      releaseExpiredHoldsEverywhere(later),
    ]);

    expect(released.reduce((sum, n) => sum + n, 0)).toBe(1);
    expect(await ledgerReasons(s, placed.id)).toEqual(['order_placed', 'order_expired']);
    expect(await stock(s, mug)).toEqual({ onHand: 2, reserved: 0 });
  }, 60_000);
});

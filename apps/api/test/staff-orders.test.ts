// Staff orders over HTTP (M2 design note, "API"): routes, roles, the list's paging,
// filters and search, and the problem responses. The order rules themselves (reservations,
// the state machine, races) are covered by orders.test.ts against the service.
import {
  orderSchema,
  ordersResponseSchema,
  problemDetailsSchema,
  productSchema,
  type Order,
} from '@stockroom/shared';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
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
import { UserModel } from '../src/modules/users/user.model.ts';
import { testAppConfig } from './helpers/app-config.ts';
import { captureLogger } from './helpers/capture-logger.ts';
import { startMongoReplicaSet } from './helpers/mongo.ts';
import { codeOf, orgFixtures, type TestUser } from './helpers/org-fixtures.ts';

const app = createApp({ ...testAppConfig, logger: captureLogger().logger, readinessChecks: [] });
const { user, api, createOrg, addMember } = orgFixtures(app);

let replSet: MongoMemoryReplSet;

beforeAll(async () => {
  replSet = await startMongoReplicaSet();
  await connectMongo(replSet.getUri('stockroom_staff_orders_test'), captureLogger().logger);
  for (const m of [UserModel, SessionModel, OrganisationModel, MembershipModel]) {
    await m.syncIndexes();
  }
  for (const m of [ProductModel, VariantModel, StockMovementModel, OrderModel, CounterModel]) {
    await m.syncIndexes();
  }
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
    await ProductModel.deleteMany({});
    await VariantModel.deleteMany({});
    await StockMovementModel.deleteMany({});
    await OrderModel.deleteMany({});
    await CounterModel.deleteMany({});
  });
});

interface Shop {
  owner: TestUser;
  staff: TestUser;
  orgId: string;
  names: { owner: string; staff: string };
  /** Variant ids by SKU. */
  mug: string;
  tee: string;
}

let shops = 0;

async function shop(): Promise<Shop> {
  shops += 1;
  const names = { owner: `Owner${String(shops)}`, staff: `Staff${String(shops)}` };
  const owner = await user(names.owner);
  const staff = await user(names.staff);
  const orgId = await createOrg(owner, `Shop ${String(shops)}`);
  await addMember(orgId, staff, 'staff');
  return {
    owner,
    staff,
    orgId,
    names,
    mug: await item(owner, orgId, 'MUG', 10),
    tee: await item(owner, orgId, 'TEE', 2),
  };
}

async function item(owner: TestUser, orgId: string, sku: string, onHand: number): Promise<string> {
  const res = await api(owner, 'post', `/orgs/${orgId}/products`)
    .send({ name: `Item ${sku}`, status: 'active', variant: { sku, priceMinor: 1500, onHand } })
    .expect(201);
  const variant = productSchema.parse(res.body).variants[0];
  if (variant === undefined) throw new Error('No variant');
  return variant.id;
}

async function placeOrder(
  s: Shop,
  as: TestUser,
  lines: [string, number][],
  customer: { name: string; email?: string } = { name: 'Ann Customer', email: 'ann@example.com' },
): Promise<Order> {
  const res = await api(as, 'post', `/orgs/${s.orgId}/orders`)
    .send({ customer, lines: lines.map(([variantId, quantity]) => ({ variantId, quantity })) })
    .expect(201);
  return orderSchema.parse(res.body);
}

function transition(s: Shop, as: TestUser, orderId: string, to: string) {
  return api(as, 'post', `/orgs/${s.orgId}/orders/${orderId}/transitions`).send({ to });
}

describe('placing a staff order', () => {
  it('lets any member enter an order, which reserves stock', async () => {
    const s = await shop();
    const order = await placeOrder(s, s.staff, [[s.mug, 3]], { name: 'Phone customer' });
    expect(order).toMatchObject({
      number: 1001,
      source: 'staff',
      status: 'pending',
      customer: { name: 'Phone customer', email: null },
      totalMinor: 4500,
    });
    const product = await api(s.owner, 'get', `/orgs/${s.orgId}/products?q=MUG`).expect(200);
    expect(JSON.stringify(product.body)).toContain('"reserved":3');
  });

  it('answers OUT_OF_STOCK with one field error per short line, and VALIDATION_FAILED for bad input', async () => {
    const s = await shop();
    const short = await api(s.staff, 'post', `/orgs/${s.orgId}/orders`)
      .send({
        customer: { name: 'Ann' },
        lines: [
          { variantId: s.mug, quantity: 1 },
          { variantId: s.tee, quantity: 5 },
        ],
      })
      .expect(409);
    expect(problemDetailsSchema.parse(short.body)).toMatchObject({
      code: 'OUT_OF_STOCK',
      errors: [{ path: 'lines.1.quantity', message: 'Only 2 available' }],
    });

    const bad = await api(s.staff, 'post', `/orgs/${s.orgId}/orders`)
      .send({ customer: { name: '' }, lines: [] })
      .expect(400);
    expect(codeOf(bad)).toBe('VALIDATION_FAILED');
  });

  it("is a 404 for outsiders, and can't use another shop's variant", async () => {
    const s = await shop();
    const other = await shop();
    const outsider = await api(other.owner, 'post', `/orgs/${s.orgId}/orders`)
      .send({ customer: { name: 'Ann' }, lines: [{ variantId: s.mug, quantity: 1 }] })
      .expect(404);
    expect(codeOf(outsider)).toBe('NOT_FOUND');

    const foreign = await api(other.owner, 'post', `/orgs/${other.orgId}/orders`)
      .send({ customer: { name: 'Ann' }, lines: [{ variantId: s.mug, quantity: 1 }] })
      .expect(400);
    expect(problemDetailsSchema.parse(foreign.body).errors).toEqual([
      { path: 'lines.0.variantId', message: 'No such product' },
    ]);
  });

  it('needs a signed-in member', async () => {
    const s = await shop();
    await api(undefined, 'get', `/orgs/${s.orgId}/orders`).expect(401);
  });
});

describe('changing an order over HTTP', () => {
  it('follows the table and the roles: staff pay and fulfil, owners and admins cancel and refund', async () => {
    const s = await shop();
    const order = await placeOrder(s, s.staff, [[s.mug, 1]]);

    expect(codeOf(await transition(s, s.staff, order.id, 'cancelled').expect(403))).toBe(
      'FORBIDDEN',
    );
    expect(codeOf(await transition(s, s.staff, order.id, 'fulfilled').expect(409))).toBe(
      'INVALID_TRANSITION',
    );
    const paid = orderSchema.parse(
      (await transition(s, s.staff, order.id, 'paid').expect(200)).body,
    );
    expect(paid.status).toBe('paid');
    expect(codeOf(await transition(s, s.staff, order.id, 'refunded').expect(403))).toBe(
      'FORBIDDEN',
    );
    await transition(s, s.owner, order.id, 'refunded').expect(200);

    const read = orderSchema.parse(
      (await api(s.staff, 'get', `/orgs/${s.orgId}/orders/${order.id}`).expect(200)).body,
    );
    expect(read.history.map((h) => [h.to, h.actor?.name])).toEqual([
      ['pending', s.names.staff],
      ['paid', s.names.staff],
      ['refunded', s.names.owner],
    ]);
  });

  it('refuses an unknown status in the body, and an order of another shop', async () => {
    const s = await shop();
    const other = await shop();
    const order = await placeOrder(s, s.owner, [[s.mug, 1]]);
    expect(codeOf(await transition(s, s.owner, order.id, 'shipped').expect(400))).toBe(
      'VALIDATION_FAILED',
    );
    await api(other.owner, 'get', `/orgs/${other.orgId}/orders/${order.id}`).expect(404);
    await api(other.owner, 'post', `/orgs/${other.orgId}/orders/${order.id}/transitions`)
      .send({ to: 'paid' })
      .expect(404);
  });
});

describe('the order list', () => {
  async function list(s: Shop, query = '') {
    const res = await api(s.staff, 'get', `/orgs/${s.orgId}/orders${query}`).expect(200);
    return ordersResponseSchema.parse(res.body);
  }

  it('pages newest first with a cursor', async () => {
    const s = await shop();
    for (let i = 0; i < 5; i += 1) await placeOrder(s, s.owner, [[s.mug, 1]]);
    const first = await list(s, '?limit=2');
    expect(first.orders.map((o) => o.number)).toEqual([1005, 1004]);
    expect(first.nextCursor).toBe(1004);
    const second = await list(s, `?limit=2&before=${String(first.nextCursor)}`);
    expect(second.orders.map((o) => o.number)).toEqual([1003, 1002]);
    const last = await list(s, `?limit=2&before=${String(second.nextCursor)}`);
    expect(last.orders.map((o) => o.number)).toEqual([1001]);
    expect(last.nextCursor).toBeNull();
    expect(last.orders[0]).toMatchObject({ itemCount: 1, totalMinor: 1500, source: 'staff' });
  });

  it('filters by status and finds orders by number or the start of an email', async () => {
    const s = await shop();
    const a = await placeOrder(s, s.owner, [[s.mug, 1]], { name: 'Ann', email: 'ann@example.com' });
    await placeOrder(s, s.owner, [[s.mug, 2]], { name: 'Bob', email: 'bob@example.com' });
    await transition(s, s.owner, a.id, 'paid').expect(200);

    expect((await list(s, '?status=paid')).orders.map((o) => o.number)).toEqual([1001]);
    expect((await list(s, '?status=pending')).orders.map((o) => o.number)).toEqual([1002]);
    expect((await list(s, '?q=%231002')).orders.map((o) => o.customer.name)).toEqual(['Bob']);
    expect((await list(s, '?q=1001')).orders.map((o) => o.customer.name)).toEqual(['Ann']);
    expect((await list(s, '?q=BOB%40')).orders.map((o) => o.number)).toEqual([1002]);
    // Regex characters are text, not a pattern.
    expect((await list(s, '?q=.*')).orders).toEqual([]);
  });

  it("shows only the shop's own orders", async () => {
    const s = await shop();
    const other = await shop();
    await placeOrder(other, other.owner, [[other.mug, 1]]);
    expect((await list(s)).orders).toEqual([]);
  });

  it('releases expired holds before listing, so statuses are current', async () => {
    const s = await shop();
    const order = await placeOrder(s, s.owner, [[s.tee, 2]]);
    await withTenant(s.orgId, () =>
      OrderModel.updateOne(
        { orgId: s.orgId, _id: order.id },
        { $set: { holdUntil: new Date(Date.now() - 1000) } },
      ),
    );
    expect((await list(s)).orders[0]?.status).toBe('cancelled');
    const product = await api(s.owner, 'get', `/orgs/${s.orgId}/products?q=TEE`).expect(200);
    expect(JSON.stringify(product.body)).toContain('"reserved":0');
  });

  it('refuses a malformed cursor or status', async () => {
    const s = await shop();
    await api(s.staff, 'get', `/orgs/${s.orgId}/orders?before=abc`).expect(400);
    await api(s.staff, 'get', `/orgs/${s.orgId}/orders?status=lost`).expect(400);
  });
});

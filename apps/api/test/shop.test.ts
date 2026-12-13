// The public shop over HTTP (M2 design note, "Public shop"): what a visitor can see, the
// checkout and its abuse limits, and the customer's private order page.
import {
  CHECKOUT_MAX_LINE_QUANTITY,
  MAX_PENDING_CHECKOUTS,
  checkoutResponseSchema,
  customerOrderSchema,
  ordersResponseSchema,
  problemDetailsSchema,
  productSchema,
  shopProductsResponseSchema,
  shopSchema,
} from '@stockroom/shared';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { connectMongo, disconnectMongo } from '../src/db/mongo.ts';
import { unscoped } from '../src/lib/tenant-context.ts';
import { AuditEventModel } from '../src/modules/audit/audit.model.ts';
import { SessionModel } from '../src/modules/auth/session.model.ts';
import { ProductModel } from '../src/modules/catalogue/product.model.ts';
import { StockMovementModel } from '../src/modules/catalogue/stock-movement.model.ts';
import { VariantModel } from '../src/modules/catalogue/variant.model.ts';
import { CounterModel } from '../src/modules/orders/counter.model.ts';
import { OrderModel } from '../src/modules/orders/order.model.ts';
import { MembershipModel } from '../src/modules/orgs/membership.model.ts';
import { OrganisationModel } from '../src/modules/orgs/organisation.model.ts';
import { SHOP_LIMITS } from '../src/modules/shop/shop.routes.ts';
import { UserModel } from '../src/modules/users/user.model.ts';
import { testAppConfig } from './helpers/app-config.ts';
import { captureLogger } from './helpers/capture-logger.ts';
import { createMemoryRateLimitStore } from './helpers/memory-rate-limit-store.ts';
import { startMongoReplicaSet } from './helpers/mongo.ts';
import { codeOf, orgFixtures, type TestUser } from './helpers/org-fixtures.ts';

const logs = captureLogger();
const app = createApp({ ...testAppConfig, logger: logs.logger, readinessChecks: [] });
const { user, api, createOrg } = orgFixtures(app);

let replSet: MongoMemoryReplSet;

beforeAll(async () => {
  replSet = await startMongoReplicaSet();
  await connectMongo(replSet.getUri('stockroom_shop_test'), captureLogger().logger);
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

interface TestShop {
  owner: TestUser;
  orgId: string;
  slug: string;
  /** Variant ids. */
  mug: string;
  tee: string;
}

let shops = 0;

async function shop({ open = true } = {}): Promise<TestShop> {
  shops += 1;
  const owner = await user(`Owner${String(shops)}`);
  const orgId = await createOrg(owner, `Corner Shop ${String(shops)}`);
  if (open) await api(owner, 'patch', `/orgs/${orgId}`).send({ shopOpen: true }).expect(200);
  const org = await OrganisationModel.findById(orgId);
  if (org === null) throw new Error('No org');
  return {
    owner,
    orgId,
    slug: org.slug,
    mug: await item(owner, orgId, 'Mug', 'MUG', 20),
    tee: await item(owner, orgId, 'Tee', 'TEE', 3),
  };
}

async function item(
  owner: TestUser,
  orgId: string,
  name: string,
  sku: string,
  onHand: number,
  status = 'active',
): Promise<string> {
  const res = await api(owner, 'post', `/orgs/${orgId}/products`)
    .send({ name, status, variant: { sku, priceMinor: 1250, onHand } })
    .expect(201);
  const variant = productSchema.parse(res.body).variants[0];
  if (variant === undefined) throw new Error('No variant');
  return variant.id;
}

/** A visitor: no cookies, from the dashboard's own origin. */
function visitor(method: 'get' | 'post', path: string) {
  return api(undefined, method, `/shop${path}`);
}

const ann = { name: 'Ann Customer', email: 'Ann@Example.com' };

function checkout(s: TestShop, lines: [string, number][], customer = ann) {
  return visitor('post', `/${s.slug}/checkout`).send({
    customer,
    lines: lines.map(([variantId, quantity]) => ({ variantId, quantity })),
  });
}

describe('seeing a shop', () => {
  it('shows an open shop, and answers the same 404 for a closed or unknown one', async () => {
    const open = await shop();
    const res = await visitor('get', `/${open.slug}`).expect(200);
    expect(shopSchema.strict().parse(res.body)).toEqual({
      name: 'Corner Shop 1',
      slug: open.slug,
      currency: 'USD',
      payments: null,
    });

    const closed = await shop({ open: false });
    for (const path of [`/${closed.slug}`, `/${closed.slug}/products`, '/no-such-shop']) {
      const missing = await visitor('get', path).expect(404);
      expect(problemDetailsSchema.parse(missing.body).detail).toBe('No such shop.');
    }
    expect(codeOf(await checkout(closed, [[closed.mug, 1]]).expect(404))).toBe('NOT_FOUND');
  });

  it('lists active products by name with availability, and nothing internal', async () => {
    const s = await shop();
    await item(s.owner, s.orgId, 'Apron', 'APRON', 0);
    await item(s.owner, s.orgId, 'Secret', 'SECRET', 5, 'draft');

    const res = await visitor('get', `/${s.slug}/products`).expect(200);
    const { products } = shopProductsResponseSchema.parse(res.body);
    expect(products.map((p) => [p.name, p.variants[0]?.availability])).toEqual([
      ['Apron', { state: 'sold_out' }],
      ['Mug', { state: 'in_stock' }],
      ['Tee', { state: 'low', left: 3 }],
    ]);
    // Stock levels, SKUs and statuses are the shop's business.
    const body = JSON.stringify(res.body);
    for (const internal of ['onHand', 'reserved', 'sku', 'MUG', 'status', '"available"']) {
      expect(body).not.toContain(internal);
    }
  });

  it('searches and pages through the products', async () => {
    const s = await shop();
    const found = await visitor('get', `/${s.slug}/products?q=mu`).expect(200);
    expect(shopProductsResponseSchema.parse(found.body).products.map((p) => p.name)).toEqual([
      'Mug',
    ]);

    const first = shopProductsResponseSchema.parse(
      (await visitor('get', `/${s.slug}/products?limit=1`).expect(200)).body,
    );
    expect(first.products.map((p) => p.name)).toEqual(['Mug']);
    const second = shopProductsResponseSchema.parse(
      (
        await visitor(
          'get',
          `/${s.slug}/products?limit=1&cursor=${String(first.nextCursor)}`,
        ).expect(200)
      ).body,
    );
    expect(second).toMatchObject({ products: [{ name: 'Tee' }], nextCursor: null });
  });

  it('shows stock held by an abandoned checkout again once its hold has run out', async () => {
    const s = await shop();
    await checkout(s, [[s.tee, 3]]).expect(201);
    const held = shopProductsResponseSchema.parse(
      (await visitor('get', `/${s.slug}/products?q=tee`).expect(200)).body,
    );
    expect(held.products[0]?.variants[0]?.availability).toEqual({ state: 'sold_out' });

    await expireHolds();
    const back = shopProductsResponseSchema.parse(
      (await visitor('get', `/${s.slug}/products?q=tee`).expect(200)).body,
    );
    expect(back.products[0]?.variants[0]?.availability).toEqual({ state: 'low', left: 3 });
  });
});

describe('checking out', () => {
  it('places a pending order that holds the stock for 40 minutes', async () => {
    const s = await shop();
    const before = Date.now();
    const res = await checkout(s, [
      [s.mug, 2],
      [s.tee, 1],
    ]).expect(201);
    const { token, order, payment } = checkoutResponseSchema.parse(res.body);

    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // Payments are off here: the customer pays the shop directly, as in M2.
    expect(payment).toBeNull();
    expect(order.payment).toBeNull();
    expect(order).toMatchObject({
      shop: { slug: s.slug },
      number: 1001,
      status: 'pending',
      customer: { name: 'Ann Customer', maskedEmail: 'a•••@example.com' },
      totalMinor: 3750,
      lines: [
        { name: 'Mug', quantity: 2, lineTotalMinor: 2500 },
        { name: 'Tee', quantity: 1, lineTotalMinor: 1250 },
      ],
    });
    const holdMs = Date.parse(order.holdUntil ?? '') - before;
    expect(holdMs).toBeGreaterThan(39 * 60_000);
    expect(holdMs).toBeLessThanOrEqual(41 * 60_000);

    // The shop sees it, with the full email, as a checkout order.
    const list = await api(s.owner, 'get', `/orgs/${s.orgId}/orders`).expect(200);
    expect(ordersResponseSchema.parse(list.body).orders).toMatchObject([
      { number: 1001, source: 'checkout', customer: { email: 'ann@example.com' } },
    ]);
  });

  it('stores only a hash of the link token, and logs neither the token nor the email', async () => {
    const s = await shop();
    const { token } = checkoutResponseSchema.parse((await checkout(s, [[s.mug, 1]])).body);
    const stored = await unscoped('test: read the raw order', () => OrderModel.findOne().lean());
    expect(stored?.publicTokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(stored)).not.toContain(token);

    const audit = await AuditEventModel.findOne({ action: 'order.placed' }).lean();
    expect(audit?.actorUserId).toBeNull();
    expect(JSON.stringify(audit)).not.toContain('example.com');
    const logged = JSON.stringify(logs.lines);
    expect(logged).not.toContain(token);
    expect(logged).not.toContain('ann@example.com');
  });

  it('refuses drafts, more than 10 of a line, a missing email, and what is out of stock', async () => {
    const s = await shop();
    const draft = await item(s.owner, s.orgId, 'Draft', 'DRAFT', 5, 'draft');
    const notForSale = await checkout(s, [[draft, 1]]).expect(400);
    expect(problemDetailsSchema.parse(notForSale.body).errors).toEqual([
      { path: 'lines.0.variantId', message: 'DRAFT is not for sale' },
    ]);

    const tooMany = await checkout(s, [[s.mug, CHECKOUT_MAX_LINE_QUANTITY + 1]]).expect(400);
    expect(codeOf(tooMany)).toBe('VALIDATION_FAILED');

    const noEmail = await visitor('post', `/${s.slug}/checkout`)
      .send({ customer: { name: 'Ann' }, lines: [{ variantId: s.mug, quantity: 1 }] })
      .expect(400);
    expect(problemDetailsSchema.parse(noEmail.body).errors).toEqual([
      expect.objectContaining({ path: 'customer.email' }),
    ]);

    const short = await checkout(s, [[s.tee, 4]]).expect(409);
    expect(problemDetailsSchema.parse(short.body)).toMatchObject({
      code: 'OUT_OF_STOCK',
      errors: [{ path: 'lines.0.quantity', message: 'Only 3 available' }],
    });
  });

  it("can't buy another shop's products", async () => {
    const s = await shop();
    const other = await shop();
    const res = await checkout(s, [[other.mug, 1]]).expect(400);
    expect(problemDetailsSchema.parse(res.body).errors).toEqual([
      { path: 'lines.0.variantId', message: 'No such product' },
    ]);
  });

  it(`allows ${String(MAX_PENDING_CHECKOUTS)} unpaid orders per email, counting only running holds`, async () => {
    const s = await shop();
    for (let i = 0; i < MAX_PENDING_CHECKOUTS; i += 1) {
      await checkout(s, [[s.mug, 1]], { name: 'Ann', email: 'ann@example.com' }).expect(201);
    }
    // The email matches whatever its case.
    const refused = await checkout(s, [[s.mug, 1]], { name: 'Ann', email: 'ANN@example.com' });
    expect(refused.status).toBe(409);
    expect(codeOf(refused)).toBe('PENDING_ORDER_LIMIT');

    await checkout(s, [[s.mug, 1]], { name: 'Bob', email: 'bob@example.com' }).expect(201);

    await expireHolds();
    await checkout(s, [[s.mug, 1]], { name: 'Ann', email: 'ann@example.com' }).expect(201);
  });

  it('limits checkouts per IP address', async () => {
    const limited = createApp({
      ...testAppConfig,
      rateLimitStore: createMemoryRateLimitStore(),
      logger: captureLogger().logger,
      readinessChecks: [],
    });
    const s = await shop();
    const send = () =>
      orgFixtures(limited)
        .api(undefined, 'post', `/shop/${s.slug}/checkout`)
        .send({ customer: ann, lines: [] });
    // Empty orders are refused, but every attempt counts.
    for (let i = 0; i < SHOP_LIMITS.checkout.limit; i += 1) await send().expect(400);
    const blocked = await send().expect(429);
    expect(codeOf(blocked)).toBe('RATE_LIMITED');
    expect(blocked.headers['retry-after']).toBeDefined();
  });
});

describe("the customer's order page", () => {
  it('shows the order for its token, and nothing for any other token or shop', async () => {
    const s = await shop();
    const other = await shop();
    const { token } = checkoutResponseSchema.parse((await checkout(s, [[s.mug, 1]])).body);

    const res = await visitor('post', `/${s.slug}/orders/lookup`).send({ token }).expect(200);
    expect(customerOrderSchema.strict().parse(res.body)).toMatchObject({
      number: 1001,
      status: 'pending',
      customer: { maskedEmail: 'a•••@example.com' },
    });

    const wrong = token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A');
    await visitor('post', `/${s.slug}/orders/lookup`).send({ token: wrong }).expect(404);
    await visitor('post', `/${other.slug}/orders/lookup`).send({ token }).expect(404);
    expect(
      codeOf(
        await visitor('post', `/${s.slug}/orders/lookup`).send({ token: 'short' }).expect(400),
      ),
    ).toBe('VALIDATION_FAILED');
  });

  it('follows the order as the shop changes it, also after the shop closes', async () => {
    const s = await shop();
    const placed = checkoutResponseSchema.parse((await checkout(s, [[s.mug, 1]])).body);
    const list = ordersResponseSchema.parse(
      (await api(s.owner, 'get', `/orgs/${s.orgId}/orders`).expect(200)).body,
    );
    const orderId = list.orders[0]?.id ?? '';
    await api(s.owner, 'post', `/orgs/${s.orgId}/orders/${orderId}/transitions`)
      .send({ to: 'paid' })
      .expect(200);
    await api(s.owner, 'patch', `/orgs/${s.orgId}`).send({ shopOpen: false }).expect(200);

    const res = await visitor('post', `/${s.slug}/orders/lookup`)
      .send({ token: placed.token })
      .expect(200);
    expect(customerOrderSchema.parse(res.body)).toMatchObject({ status: 'paid', holdUntil: null });
  });

  it('shows an order whose hold ran out as cancelled', async () => {
    const s = await shop();
    const { token } = checkoutResponseSchema.parse((await checkout(s, [[s.mug, 1]])).body);
    await expireHolds();
    const res = await visitor('post', `/${s.slug}/orders/lookup`).send({ token }).expect(200);
    expect(customerOrderSchema.parse(res.body).status).toBe('cancelled');
  });
});

/** Moves every pending hold into the past, as if 40 minutes had gone by. */
async function expireHolds(): Promise<void> {
  await unscoped('test: let holds run out', () =>
    OrderModel.updateMany(
      { status: 'pending' },
      { $set: { holdUntil: new Date(Date.now() - 1000) } },
    ),
  );
}

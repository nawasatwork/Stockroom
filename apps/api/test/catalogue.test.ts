// Products, variants, stock and the ledger over HTTP, against a real MongoDB replica set
// (M2 design note; ADR 0012 tenant isolation, ADR 0015 money, ADR 0016 stock).
import {
  productSchema,
  productsResponseSchema,
  stockMovementsResponseSchema,
  variantSchema,
  type Product,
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
import { MembershipModel } from '../src/modules/orgs/membership.model.ts';
import { OrganisationModel } from '../src/modules/orgs/organisation.model.ts';
import { UserModel } from '../src/modules/users/user.model.ts';
import { testAppConfig } from './helpers/app-config.ts';
import { captureLogger } from './helpers/capture-logger.ts';
import { startMongoReplicaSet } from './helpers/mongo.ts';
import { codeOf, orgFixtures, type TestUser } from './helpers/org-fixtures.ts';
import { describeTenantScopedModel, type ScopedModel } from './helpers/tenant-scoped-suite.ts';

const app = createApp({ ...testAppConfig, logger: captureLogger().logger, readinessChecks: [] });
const { user, api, createOrg, addMember } = orgFixtures(app);

let replSet: MongoMemoryReplSet;

beforeAll(async () => {
  replSet = await startMongoReplicaSet();
  await connectMongo(replSet.getUri('stockroom_catalogue_test'), captureLogger().logger);
  await Promise.all(
    [UserModel, SessionModel, OrganisationModel, MembershipModel].map((m) => m.syncIndexes()),
  );
  await ProductModel.syncIndexes();
  await VariantModel.syncIndexes();
  await StockMovementModel.syncIndexes();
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
  });
});

describeTenantScopedModel(ProductModel as unknown as ScopedModel, () => ({
  name: 'Mug',
  nameLower: 'mug',
}));
describeTenantScopedModel(VariantModel as unknown as ScopedModel, () => ({
  productId: new Types.ObjectId(),
  sku: `SKU-${new Types.ObjectId().toString()}`,
  skuKey: `sku-${new Types.ObjectId().toString()}`,
  priceMinor: 100,
}));
describeTenantScopedModel(StockMovementModel as unknown as ScopedModel, () => ({
  variantId: new Types.ObjectId(),
  productId: new Types.ObjectId(),
  reason: 'adjustment',
}));

interface Shop {
  owner: TestUser;
  orgId: string;
}

async function shop(ownerName = 'Alice'): Promise<Shop> {
  const owner = await user(ownerName);
  return { owner, orgId: await createOrg(owner, `${ownerName}'s shop`) };
}

async function product(
  { owner, orgId }: Shop,
  name: string,
  variant: { sku: string; priceMinor?: number; onHand?: number },
  status = 'active',
): Promise<Product> {
  const res = await api(owner, 'post', `/orgs/${orgId}/products`)
    .send({ name, status, variant: { priceMinor: 1000, ...variant } })
    .expect(201);
  return productSchema.parse(res.body);
}

function firstVariant(p: Product) {
  const variant = p.variants[0];
  if (variant === undefined) throw new Error('Product without variants');
  return variant;
}

describe('creating and editing products', () => {
  it('creates a product with its first variant, opening stock in the ledger, and audits it', async () => {
    const s = await shop();
    const p = await product(s, 'Blue T-shirt', { sku: 'TS-BLU-M', priceMinor: 1999, onHand: 12 });

    expect(p).toMatchObject({ name: 'Blue T-shirt', status: 'active', description: '' });
    expect(firstVariant(p)).toMatchObject({
      sku: 'TS-BLU-M',
      priceMinor: 1999,
      onHand: 12,
      reserved: 0,
      available: 12,
      archived: false,
    });

    const ledger = await api(s.owner, 'get', `/orgs/${s.orgId}/stock-movements`).expect(200);
    expect(stockMovementsResponseSchema.parse(ledger.body).movements).toEqual([
      expect.objectContaining({ onHandDelta: 12, reason: 'adjustment', note: 'Opening stock' }),
    ]);
    const event = await AuditEventModel.findOne({ action: 'product.created' }).lean();
    expect(event?.meta).toEqual({ name: 'Blue T-shirt', sku: 'TS-BLU-M', priceMinor: 1999 });
  });

  it('lets owners and admins edit the catalogue, not staff', async () => {
    const s = await shop();
    const adam = await user('Adam');
    const sam = await user('Sam');
    await addMember(s.orgId, adam, 'admin');
    await addMember(s.orgId, sam, 'staff');
    const body = { name: 'Mug', variant: { sku: 'MUG', priceMinor: 500 } };

    await api(adam, 'post', `/orgs/${s.orgId}/products`).send(body).expect(201);
    const res = await api(sam, 'post', `/orgs/${s.orgId}/products`).send(body);
    expect(res.status).toBe(403);
    expect(codeOf(res)).toBe('FORBIDDEN');
    // Staff can still read the catalogue.
    await api(sam, 'get', `/orgs/${s.orgId}/products`).expect(200);
  });

  it('refuses invalid products: bad SKU, fractional or negative price, no variant', async () => {
    const s = await shop();
    const bodies = [
      { name: 'Mug', variant: { sku: 'has space', priceMinor: 100 } },
      { name: 'Mug', variant: { sku: 'MUG', priceMinor: 19.99 } },
      { name: 'Mug', variant: { sku: 'MUG', priceMinor: -1 } },
      { name: 'Mug' },
      { name: '', variant: { sku: 'MUG', priceMinor: 100 } },
    ];
    for (const body of bodies) {
      const res = await api(s.owner, 'post', `/orgs/${s.orgId}/products`).send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(
      await withTenant(new Types.ObjectId(s.orgId), () =>
        ProductModel.countDocuments({ orgId: new Types.ObjectId(s.orgId) }),
      ),
    ).toBe(0);
  });

  it('keeps SKUs unique per shop, ignoring case, and leaves no half-created product', async () => {
    const s = await shop();
    const other = await shop('Bob');
    await product(s, 'Mug', { sku: 'MUG-1' });
    // Another shop may use the same SKU.
    await product(other, 'Mug', { sku: 'MUG-1' });

    const res = await api(s.owner, 'post', `/orgs/${s.orgId}/products`).send({
      name: 'Other mug',
      variant: { sku: 'mug-1', priceMinor: 100 },
    });
    expect(res.status).toBe(409);
    expect(codeOf(res)).toBe('SKU_TAKEN');
    // The transaction rolled back the product too.
    const names = await withTenant(new Types.ObjectId(s.orgId), () =>
      ProductModel.find({ orgId: new Types.ObjectId(s.orgId) }).distinct('name'),
    );
    expect(names).toEqual(['Mug']);
  });

  it('updates a product, keeps search in step, and audits only real changes', async () => {
    const s = await shop();
    const p = await product(s, 'Mug', { sku: 'MUG' });

    const res = await api(s.owner, 'patch', `/orgs/${s.orgId}/products/${p.id}`)
      .send({ name: 'Enamel Camping Mug', description: 'Holds 350 ml.' })
      .expect(200);
    expect(productSchema.parse(res.body)).toMatchObject({ name: 'Enamel Camping Mug' });

    const found = await api(s.owner, 'get', `/orgs/${s.orgId}/products?q=camp`).expect(200);
    expect(productsResponseSchema.parse(found.body).products.map((x) => x.id)).toEqual([p.id]);

    await api(s.owner, 'patch', `/orgs/${s.orgId}/products/${p.id}`)
      .send({ name: 'Enamel Camping Mug' })
      .expect(200);
    const events = await AuditEventModel.find({ action: 'product.updated' }).lean();
    expect(events.map((e): unknown => e.meta)).toEqual([
      { changes: { name: { from: 'Mug', to: 'Enamel Camping Mug' }, description: 'changed' } },
    ]);
  });
});

describe('variants', () => {
  it('adds variants in order, edits price and SKU, and refuses a taken SKU', async () => {
    const s = await shop();
    const p = await product(s, 'T-shirt', { sku: 'TS-S' });
    const base = `/orgs/${s.orgId}/products/${p.id}/variants`;

    const m = variantSchema.parse(
      (
        await api(s.owner, 'post', base)
          .send({ sku: 'TS-M', title: 'M', priceMinor: 1500 })
          .expect(201)
      ).body,
    );
    expect(m.position).toBe(1);

    const edited = await api(s.owner, 'patch', `${base}/${m.id}`)
      .send({ priceMinor: 1750, sku: 'TS-MED' })
      .expect(200);
    expect(variantSchema.parse(edited.body)).toMatchObject({ priceMinor: 1750, sku: 'TS-MED' });

    const clash = await api(s.owner, 'patch', `${base}/${m.id}`).send({ sku: 'ts-s' });
    expect(clash.status).toBe(409);
    expect(codeOf(clash)).toBe('SKU_TAKEN');

    const event = await AuditEventModel.findOne({ action: 'variant.updated' }).lean();
    expect(event?.meta).toMatchObject({
      changes: { priceMinor: { from: 1500, to: 1750 }, sku: { from: 'TS-M', to: 'TS-MED' } },
    });
  });

  it('archives a variant but never the last one, nor one with reserved stock', async () => {
    const s = await shop();
    const p = await product(s, 'T-shirt', { sku: 'TS-S' });
    const base = `/orgs/${s.orgId}/products/${p.id}/variants`;
    const only = firstVariant(p);

    const last = await api(s.owner, 'delete', `${base}/${only.id}`);
    expect(last.status).toBe(409);
    expect(codeOf(last)).toBe('LAST_VARIANT');

    const m = variantSchema.parse(
      (await api(s.owner, 'post', base).send({ sku: 'TS-M', priceMinor: 1500 }).expect(201)).body,
    );
    // A pending order holds one unit (orders arrive in a later PR; set it directly).
    await withTenant(new Types.ObjectId(s.orgId), () =>
      VariantModel.updateOne(
        { orgId: new Types.ObjectId(s.orgId), _id: new Types.ObjectId(m.id) },
        { $set: { onHand: 2, reserved: 1 } },
      ),
    );
    const reserved = await api(s.owner, 'delete', `${base}/${m.id}`);
    expect(reserved.status).toBe(409);
    expect(codeOf(reserved)).toBe('INSUFFICIENT_STOCK');

    const archived = await api(s.owner, 'delete', `${base}/${only.id}`).expect(200);
    expect(variantSchema.parse(archived.body).archived).toBe(true);
    const after = productSchema.parse(
      (await api(s.owner, 'get', `/orgs/${s.orgId}/products/${p.id}`).expect(200)).body,
    );
    // Archived variants come last.
    expect(after.variants.map((v) => [v.sku, v.archived])).toEqual([
      ['TS-M', false],
      ['TS-S', true],
    ]);
  });
});

describe('stock adjustments and the ledger', () => {
  it('lets any member adjust stock, records who and why, and never goes below zero', async () => {
    const s = await shop();
    const sam = await user('Sam');
    await addMember(s.orgId, sam, 'staff');
    const v = firstVariant(await product(s, 'Mug', { sku: 'MUG', onHand: 3 }));
    const adjust = (delta: number, note = 'count') =>
      api(sam, 'post', `/orgs/${s.orgId}/variants/${v.id}/stock-adjustments`).send({ delta, note });

    expect(variantSchema.parse((await adjust(5, 'New delivery').expect(200)).body).onHand).toBe(8);
    expect(variantSchema.parse((await adjust(-2, 'Damaged').expect(200)).body).onHand).toBe(6);

    const tooMany = await adjust(-7);
    expect(tooMany.status).toBe(409);
    expect(codeOf(tooMany)).toBe('INSUFFICIENT_STOCK');
    await adjust(0).expect(400);
    await api(sam, 'post', `/orgs/${s.orgId}/variants/${v.id}/stock-adjustments`)
      .send({ delta: 1 })
      .expect(400);

    const ledger = stockMovementsResponseSchema.parse(
      (await api(sam, 'get', `/orgs/${s.orgId}/stock-movements?variantId=${v.id}`).expect(200))
        .body,
    );
    expect(ledger.movements.map((m) => [m.onHandDelta, m.note, m.actor?.name])).toEqual([
      [-2, 'Damaged', 'Sam'],
      [5, 'New delivery', 'Sam'],
      [3, 'Opening stock', 'Alice'],
    ]);
  });

  it('never takes stock below what pending orders have reserved', async () => {
    const s = await shop();
    const v = firstVariant(await product(s, 'Mug', { sku: 'MUG', onHand: 5 }));
    await withTenant(new Types.ObjectId(s.orgId), () =>
      VariantModel.updateOne(
        { orgId: new Types.ObjectId(s.orgId), _id: new Types.ObjectId(v.id) },
        { $set: { reserved: 3 } },
      ),
    );
    const adjust = (delta: number) =>
      api(s.owner, 'post', `/orgs/${s.orgId}/variants/${v.id}/stock-adjustments`).send({
        delta,
        note: 'count',
      });
    expect(codeOf(await adjust(-3))).toBe('INSUFFICIENT_STOCK');
    expect(variantSchema.parse((await adjust(-2).expect(200)).body)).toMatchObject({
      onHand: 3,
      reserved: 3,
      available: 0,
    });
  });

  it('applies concurrent removals exactly: 10 requests for 5 units, 5 succeed', async () => {
    const s = await shop();
    const v = firstVariant(await product(s, 'Mug', { sku: 'MUG', onHand: 5 }));
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        api(s.owner, 'post', `/orgs/${s.orgId}/variants/${v.id}/stock-adjustments`).send({
          delta: -1,
          note: 'sold at the counter',
        }),
      ),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(5);
    expect(results.filter((r) => r.status === 409)).toHaveLength(5);

    const orgId = new Types.ObjectId(s.orgId);
    const stored = await withTenant(orgId, () =>
      VariantModel.findOne({ orgId, _id: new Types.ObjectId(v.id) }),
    );
    expect(stored?.onHand).toBe(0);
    // The ledger adds up to the stock.
    const movements = await withTenant(orgId, () => StockMovementModel.find({ orgId }));
    expect(movements.reduce((sum, m) => sum + m.onHandDelta, 0)).toBe(0);
  });

  it('refuses adjustments to archived variants and unknown ids', async () => {
    const s = await shop();
    const p = await product(s, 'T-shirt', { sku: 'TS-S' });
    await api(s.owner, 'post', `/orgs/${s.orgId}/products/${p.id}/variants`)
      .send({ sku: 'TS-M', priceMinor: 100 })
      .expect(201);
    await api(
      s.owner,
      'delete',
      `/orgs/${s.orgId}/products/${p.id}/variants/${firstVariant(p).id}`,
    ).expect(200);
    for (const id of [firstVariant(p).id, new Types.ObjectId().toString(), 'not-an-id']) {
      await api(s.owner, 'post', `/orgs/${s.orgId}/variants/${id}/stock-adjustments`)
        .send({ delta: 1, note: 'x' })
        .expect(404);
    }
  });
});

describe('listing, search and filters', () => {
  async function page(s: Shop, query: string) {
    const res = await api(s.owner, 'get', `/orgs/${s.orgId}/products?${query}`).expect(200);
    return productsResponseSchema.parse(res.body);
  }

  async function all(s: Shop, query: string): Promise<string[]> {
    const names: string[] = [];
    let cursor: string | null = null;
    do {
      const result = await page(s, `${query}&limit=2${cursor === null ? '' : `&cursor=${cursor}`}`);
      names.push(...result.products.map((p) => p.name));
      cursor = result.nextCursor;
    } while (cursor !== null);
    return names;
  }

  it('pages through every product once, newest first or by name', async () => {
    const s = await shop();
    for (const name of ['Cup', 'apron', 'Bowl', 'Dish', 'eggcup']) {
      await product(s, name, { sku: name.toUpperCase() });
    }
    expect(await all(s, 'sort=newest')).toEqual(['eggcup', 'Dish', 'Bowl', 'apron', 'Cup']);
    expect(await all(s, 'sort=name')).toEqual(['apron', 'Bowl', 'Cup', 'Dish', 'eggcup']);
  });

  // Lists read plain data (`lean`), which gets no schema defaults: a product saved before a
  // field existed (images came in M3) has no such field in the database. It must list
  // exactly as it shows on its own page, which reads a full document with defaults.
  it('lists a product saved before newer fields existed as if it had their defaults', async () => {
    const s = await shop();
    const orgId = new Types.ObjectId(s.orgId);
    const productId = new Types.ObjectId();
    const now = new Date();
    await unscoped('a product as an older version saved it', async () => {
      await ProductModel.collection.insertOne({
        _id: productId,
        orgId,
        name: 'Old jug',
        nameLower: 'old jug',
        searchTokens: ['old', 'jug'],
        status: 'active',
        createdAt: now,
        updatedAt: now,
      });
      await VariantModel.collection.insertOne({
        orgId,
        productId,
        sku: 'JUG-OLD',
        skuKey: 'jug-old',
        priceMinor: 2500,
        onHand: 3,
        createdAt: now,
        updatedAt: now,
      });
    });

    const listed = (await page(s, 'sort=name')).products;
    const single = productSchema.parse(
      (await api(s.owner, 'get', `/orgs/${s.orgId}/products/${productId.toString()}`).expect(200))
        .body,
    );
    expect(listed).toEqual([single]);
    expect(single).toMatchObject({ description: '', images: [] });
    expect(single.variants).toEqual([
      expect.objectContaining({
        title: '',
        reserved: 0,
        available: 3,
        position: 0,
        archived: false,
      }),
    ]);
  });

  it('refuses a cursor from another sort order, or one made up', async () => {
    const s = await shop();
    for (const name of ['A', 'B', 'C']) await product(s, name, { sku: name });
    const { nextCursor } = await page(s, 'sort=newest&limit=1');
    for (const cursor of [nextCursor ?? '', 'bm9wZQ', 'not*base64']) {
      const res = await api(s.owner, 'get', `/orgs/${s.orgId}/products?sort=name&cursor=${cursor}`);
      expect(res.status, cursor).toBe(400);
      expect(codeOf(res)).toBe('VALIDATION_FAILED');
    }
  });

  it('finds products by the start of each word, or of a SKU, and treats input as text', async () => {
    const s = await shop();
    await product(s, 'Blue T-shirt', { sku: 'TS-BLU' });
    await product(s, 'Blue Mug', { sku: 'MUG-BLU' });
    await product(s, 'Red T-shirt', { sku: 'TS-RED' });

    const names = async (q: string) =>
      (await page(s, `sort=name&q=${encodeURIComponent(q)}`)).products.map((p) => p.name);
    expect(await names('blu shi')).toEqual(['Blue T-shirt']);
    expect(await names('BLUE')).toEqual(['Blue Mug', 'Blue T-shirt']);
    expect(await names('ts-')).toEqual(['Blue T-shirt', 'Red T-shirt']);
    expect(await names('lue')).toEqual([]);
    expect(await names('.*')).toEqual([]);
    expect(await names('(')).toEqual([]);
  });

  it('filters by status and by stock', async () => {
    const s = await shop();
    await product(s, 'Plenty', { sku: 'P', onHand: 50 });
    await product(s, 'Few', { sku: 'F', onHand: 3 });
    await product(s, 'None', { sku: 'N', onHand: 0 });
    await product(s, 'Draft', { sku: 'D', onHand: 9 }, 'draft');

    const names = async (q: string) =>
      (await page(s, `sort=name&${q}`)).products.map((p) => p.name);
    expect(await names('stock=in')).toEqual(['Draft', 'Few', 'Plenty']);
    expect(await names('stock=low')).toEqual(['Few']);
    expect(await names('stock=out')).toEqual(['None']);
    expect(await names('status=draft')).toEqual(['Draft']);
    expect(await names('status=active&stock=in&q=pl')).toEqual(['Plenty']);
  });
});

describe('currency lock (ADR 0015)', () => {
  it('lets the currency change until the shop has products', async () => {
    const s = await shop();
    await api(s.owner, 'patch', `/orgs/${s.orgId}`).send({ currency: 'EUR' }).expect(200);
    await product(s, 'Mug', { sku: 'MUG' });

    const res = await api(s.owner, 'patch', `/orgs/${s.orgId}`).send({ currency: 'GBP' });
    expect(res.status).toBe(409);
    expect(codeOf(res)).toBe('CURRENCY_LOCKED');
    // Other settings, and "changing" to the same currency, still work.
    await api(s.owner, 'patch', `/orgs/${s.orgId}`)
      .send({ currency: 'EUR', shopOpen: true })
      .expect(200);
  });
});

describe('tenant isolation (ADR 0012)', () => {
  it("never lets one shop read or change another's catalogue", async () => {
    const a = await shop('Alice');
    const b = await shop('Bob');
    const p = await product(a, 'Secret Mug', { sku: 'SECRET', onHand: 4 });
    const v = firstVariant(p);

    const attempts: [method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: object][] = [
      ['get', `/products/${p.id}`],
      ['patch', `/products/${p.id}`, { name: 'Stolen' }],
      ['post', `/products/${p.id}/variants`, { sku: 'X', priceMinor: 1 }],
      ['patch', `/products/${p.id}/variants/${v.id}`, { priceMinor: 1 }],
      ['delete', `/products/${p.id}/variants/${v.id}`],
      ['post', `/variants/${v.id}/stock-adjustments`, { delta: -4, note: 'x' }],
    ];
    for (const [method, path, body] of attempts) {
      // Bob, through his own shop's URL with Alice's ids...
      const own = await api(b.owner, method, `/orgs/${b.orgId}${path}`).send(body);
      expect(own.status, `${method} ${path} via own shop`).toBe(404);
      // ...and through Alice's URL, where he isn't a member.
      const theirs = await api(b.owner, method, `/orgs/${a.orgId}${path}`).send(body);
      expect(theirs.status, `${method} ${path} via their shop`).toBe(404);
    }

    const list = await api(b.owner, 'get', `/orgs/${b.orgId}/products?q=secret`).expect(200);
    expect(productsResponseSchema.parse(list.body).products).toEqual([]);
    const ledger = await api(b.owner, 'get', `/orgs/${b.orgId}/stock-movements`).expect(200);
    expect(stockMovementsResponseSchema.parse(ledger.body).movements).toEqual([]);

    const unchanged = productSchema.parse(
      (await api(a.owner, 'get', `/orgs/${a.orgId}/products/${p.id}`).expect(200)).body,
    );
    expect(unchanged).toEqual(p);
  });
});

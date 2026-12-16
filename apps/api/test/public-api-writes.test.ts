// The writing half of the public API (ADR 0029): idempotency, what a key's changes look like
// in history, and the documentation made from the code.
import { randomUUID } from 'node:crypto';
import {
  apiKeyWithSecretSchema,
  auditLogResponseSchema,
  orderSchema,
  stockMovementsResponseSchema,
  v1OrderSchema,
  v1ProductSchema,
  v1VariantSchema,
  type ApiScope,
} from '@stockroom/shared';
import type { Router } from 'express';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import { Types } from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { connectMongo, disconnectMongo } from '../src/db/mongo.ts';
import { settleBackgroundTasks } from '../src/lib/background.ts';
import { unscoped } from '../src/lib/tenant-context.ts';
import { ApiKeyModel } from '../src/modules/api-keys/api-key.model.ts';
import { AuditEventModel } from '../src/modules/audit/audit.model.ts';
import { SessionModel } from '../src/modules/auth/session.model.ts';
import { ProductModel } from '../src/modules/catalogue/product.model.ts';
import { StockMovementModel } from '../src/modules/catalogue/stock-movement.model.ts';
import { VariantModel } from '../src/modules/catalogue/variant.model.ts';
import { EventModel } from '../src/modules/events/event.model.ts';
import { JobModel } from '../src/modules/jobs/job.model.ts';
import { CounterModel } from '../src/modules/orders/counter.model.ts';
import { OrderModel } from '../src/modules/orders/order.model.ts';
import { MembershipModel } from '../src/modules/orgs/membership.model.ts';
import { OrganisationModel } from '../src/modules/orgs/organisation.model.ts';
import { ApiUsageModel } from '../src/modules/public-api/api-usage.model.ts';
import {
  IDEMPOTENCY_HOURS,
  IdempotencyModel,
} from '../src/modules/public-api/idempotency.model.ts';
import { openApiDocument } from '../src/modules/public-api/openapi.ts';
import { publicApiRouter } from '../src/modules/public-api/public-api.routes.ts';
import { UserModel } from '../src/modules/users/user.model.ts';
import { testAppConfig } from './helpers/app-config.ts';
import { captureLogger } from './helpers/capture-logger.ts';
import { startMongoReplicaSet } from './helpers/mongo.ts';
import { codeOf, orgFixtures, type TestUser } from './helpers/org-fixtures.ts';
import { describeTenantScopedModel, type ScopedModel } from './helpers/tenant-scoped-suite.ts';

const config = { ...testAppConfig, logger: captureLogger().logger, readinessChecks: [] };
const app = createApp(config);
const { user, api, createOrg } = orgFixtures(app);

let replSet: MongoMemoryReplSet;
let owner: TestUser;

beforeAll(async () => {
  replSet = await startMongoReplicaSet();
  await connectMongo(replSet.getUri('stockroom_api_writes_test'), captureLogger().logger);
  for (const m of [UserModel, SessionModel, OrganisationModel, MembershipModel]) {
    await m.syncIndexes();
  }
  for (const m of [ProductModel, VariantModel, StockMovementModel, OrderModel]) {
    await m.syncIndexes();
  }
  for (const m of [CounterModel, EventModel, JobModel, AuditEventModel]) await m.syncIndexes();
  for (const m of [ApiKeyModel, ApiUsageModel, IdempotencyModel]) await m.syncIndexes();
  owner = await user('Olivia');
});

afterAll(async () => {
  await settleBackgroundTasks();
  await disconnectMongo();
  await replSet.stop();
});

beforeEach(async () => {
  await settleBackgroundTasks();
  await unscoped('test clean-up across shops', async () => {
    await ApiUsageModel.deleteMany({});
    await IdempotencyModel.deleteMany({});
  });
});

describeTenantScopedModel(IdempotencyModel as unknown as ScopedModel, () => ({
  key: randomUUID(),
  requestHash: 'x',
  createdAt: new Date(),
}));

// ---------------------------------------------------------------------------------------
// Fixtures

interface TestShop {
  orgId: string;
  productId: string;
  mug: string;
  key: string;
}

let shops = 0;

async function makeKey(orgId: string, scopes: ApiScope[]): Promise<string> {
  const res = await api(owner, 'post', `/orgs/${orgId}/api-keys`)
    .send({ name: 'Warehouse', scopes })
    .expect(201);
  return apiKeyWithSecretSchema.parse(res.body).secret;
}

async function shop(onHand = 10): Promise<TestShop> {
  shops += 1;
  const orgId = await createOrg(owner, `Write Shop ${String(shops)}`);
  const key = await makeKey(orgId, [
    'products:read',
    'products:write',
    'orders:read',
    'orders:write',
  ]);
  const res = await call(key, 'post', '/products')
    .send({ name: 'Mug', status: 'active', variant: { sku: 'MUG-1', priceMinor: 750, onHand } })
    .expect(201);
  const product = v1ProductSchema.parse(res.body);
  return { orgId, key, productId: product.id, mug: product.variants[0]?.id ?? '' };
}

function call(key: string, method: 'get' | 'post' | 'patch', path: string) {
  return request(app)[method](`/api/v1${path}`).set('Authorization', `Bearer ${key}`);
}

const orderFor = (variantId: string, quantity = 1) => ({
  customer: { name: 'Grace Customer' },
  lines: [{ variantId, quantity }],
});

function postOrder(s: TestShop, idempotencyKey: string, body: object = orderFor(s.mug)) {
  return call(s.key, 'post', '/orders').set('Idempotency-Key', idempotencyKey).send(body);
}

async function stockOf(s: TestShop) {
  const res = await call(s.key, 'get', '/variants?sku=MUG-1').expect(200);
  const { onHand, reserved } = (res.body as { data: { onHand: number; reserved: number }[] })
    .data[0] ?? { onHand: -1, reserved: -1 };
  return { onHand, reserved };
}

const countOrders = (s: TestShop) =>
  unscoped('test check', () => OrderModel.countDocuments({ orgId: new Types.ObjectId(s.orgId) }));
const countRecords = (s: TestShop) =>
  unscoped('test check', () =>
    IdempotencyModel.countDocuments({ orgId: new Types.ObjectId(s.orgId) }),
  );

// ---------------------------------------------------------------------------------------

describe('placing an order twice', () => {
  it('creates one order when the same request arrives 20 times at once', async () => {
    const s = await shop(1);
    const key = randomUUID();
    // Only one mug: without care, a twin would answer "sold out" for an order that exists.
    const results = await Promise.all(Array.from({ length: 20 }, () => postOrder(s, key)));
    expect(results.map((res) => res.status)).toEqual(Array(20).fill(201));
    expect(new Set(results.map((res) => res.text)).size).toBe(1);
    const fresh = results.filter((res) => res.headers['idempotency-replayed'] === undefined);
    expect(fresh).toHaveLength(1);
    expect(await countOrders(s)).toBe(1);
    expect(await stockOf(s)).toEqual({ onHand: 1, reserved: 1 });
  });

  it('answers later with the first answer, also when the order has changed since', async () => {
    const s = await shop();
    const first = await postOrder(s, 'order-1').expect(201);
    const { id } = v1OrderSchema.parse(first.body);
    await call(s.key, 'post', `/orders/${id}/pay`).expect(200);
    const again = await postOrder(s, 'order-1').expect(201);
    expect(again.text).toBe(first.text);
    expect(again.headers['idempotency-replayed']).toBe('true');
    expect(again.headers['content-type']).toBe(first.headers['content-type']);

    // The same content with its fields in another order is the same request.
    const { customer, lines } = orderFor(s.mug);
    await postOrder(s, 'order-1', { lines, customer }).expect(201);
    expect(await countOrders(s)).toBe(1);
    await postOrder(s, 'order-2').expect(201);
    expect(await countOrders(s)).toBe(2);
  });

  it('refuses a key that was used for something else', async () => {
    const s = await shop();
    await postOrder(s, 'k1').expect(201);
    const other = await postOrder(s, 'k1', orderFor(s.mug, 2)).expect(422);
    expect(codeOf(other)).toBe('IDEMPOTENCY_KEY_REUSED');
    const elsewhere = await call(s.key, 'post', `/variants/${s.mug}/stock-adjustments`)
      .set('Idempotency-Key', 'k1')
      .send({ delta: 1, note: 'x' })
      .expect(422);
    expect(codeOf(elsewhere)).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await countOrders(s)).toBe(1);
  });

  it('insists on a key', async () => {
    const s = await shop();
    const missing = await call(s.key, 'post', '/orders').send(orderFor(s.mug)).expect(400);
    expect(codeOf(missing)).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect(codeOf(await postOrder(s, 'with space').expect(400))).toBe('IDEMPOTENCY_KEY_REQUIRED');
    expect(codeOf(await postOrder(s, 'x'.repeat(256)).expect(400))).toBe(
      'IDEMPOTENCY_KEY_REQUIRED',
    );
    expect(await countOrders(s)).toBe(0);
  });

  it('remembers no failure: the same key works once the reason is gone', async () => {
    const s = await shop(1);
    expect(codeOf(await postOrder(s, 'k', orderFor(s.mug, 2)).expect(409))).toBe('OUT_OF_STOCK');
    expect(await countRecords(s)).toBe(0);
    await call(s.key, 'post', `/variants/${s.mug}/stock-adjustments`)
      .set('Idempotency-Key', 'delivery')
      .send({ delta: 5, note: 'Delivery' })
      .expect(201);
    await postOrder(s, 'k', orderFor(s.mug, 2)).expect(201);
  });

  it('leaves neither order nor record when it fails right before the end', async () => {
    const s = await shop();
    const broken = vi.spyOn(IdempotencyModel, 'updateOne').mockImplementationOnce(() => {
      throw new Error('the process dies here');
    });
    try {
      await postOrder(s, 'k').expect(500);
    } finally {
      broken.mockRestore();
    }
    expect(await countOrders(s)).toBe(0);
    expect(await countRecords(s)).toBe(0);
    expect(await stockOf(s)).toEqual({ onHand: 10, reserved: 0 });
    await postOrder(s, 'k').expect(201);
  });

  it('keeps the keys of two shops apart', async () => {
    const [a, b] = [await shop(), await shop()];
    const first = await postOrder(a, 'same').expect(201);
    const second = await postOrder(b, 'same').expect(201);
    expect(second.headers).not.toHaveProperty('idempotency-replayed');
    expect(v1OrderSchema.parse(second.body).id).not.toBe(v1OrderSchema.parse(first.body).id);
  });

  it('deletes the records after a day', () => {
    const ttl = IdempotencyModel.schema.indexes().find(([keys]) => 'createdAt' in keys);
    expect(ttl?.[1]).toMatchObject({ expireAfterSeconds: IDEMPOTENCY_HOURS * 3600 });
  });
});

describe('changing things with a key', () => {
  it('takes an order from placed to fulfilled, and history names the key', async () => {
    const s = await shop();
    const placed = v1OrderSchema.parse((await postOrder(s, 'k').expect(201)).body);
    expect(placed).toMatchObject({ source: 'api', status: 'pending', totalMinor: 750 });
    const days = (Date.parse(placed.holdUntil ?? '') - Date.parse(placed.placedAt)) / 86_400_000;
    expect(days).toBeCloseTo(7, 2);

    const step = (name: string) => call(s.key, 'post', `/orders/${placed.id}/${name}`);
    const early = await step('fulfil').expect(409);
    expect(codeOf(early)).toBe('INVALID_TRANSITION');
    expect((await step('pay').send({ reason: 'bank transfer' }).expect(200)).body).toMatchObject({
      status: 'paid',
    });
    expect(await stockOf(s)).toEqual({ onHand: 9, reserved: 0 });
    // Again: the same answer, and nothing happens twice.
    await step('pay').expect(200);
    expect(await stockOf(s)).toEqual({ onHand: 9, reserved: 0 });
    await step('fulfil').send({ reason: 'Parcel 1' }).expect(200);
    expect(codeOf(await step('pay').expect(409))).toBe('INVALID_TRANSITION');
    expect(codeOf(await step('cancel').expect(409))).toBe('INVALID_TRANSITION');

    const seen = await api(owner, 'get', `/orgs/${s.orgId}/orders/${placed.id}`).expect(200);
    const { history } = orderSchema.parse(seen.body);
    expect(history.map((h) => [h.to, h.actor?.name, h.reason])).toEqual([
      ['pending', 'API key "Warehouse"', ''],
      ['paid', 'API key "Warehouse"', 'bank transfer'],
      ['fulfilled', 'API key "Warehouse"', 'Parcel 1'],
    ]);
    const ledger = await api(owner, 'get', `/orgs/${s.orgId}/stock-movements`).expect(200);
    const { movements } = stockMovementsResponseSchema.parse(ledger.body);
    expect(new Set(movements.map((m) => m.actor?.name))).toEqual(new Set(['API key "Warehouse"']));
    const log = await api(owner, 'get', `/orgs/${s.orgId}/audit`).expect(200);
    const { events } = auditLogResponseSchema.parse(log.body);
    expect(events.find((e) => e.action === 'order.placed')?.actor).toMatchObject({
      name: 'API key "Warehouse"',
      email: null,
    });
  });

  it('gives the same answer to ten identical steps at once', async () => {
    const s = await shop();
    const { id } = v1OrderSchema.parse((await postOrder(s, 'k').expect(201)).body);
    const results = await Promise.all(
      Array.from({ length: 10 }, () => call(s.key, 'post', `/orders/${id}/pay`)),
    );
    expect(results.map((res) => res.status)).toEqual(Array(10).fill(200));
    expect(await stockOf(s)).toEqual({ onHand: 9, reserved: 0 });
  });

  it('cancels an unpaid order and gives the stock back; there is no refund', async () => {
    const s = await shop();
    const { id } = v1OrderSchema.parse((await postOrder(s, 'k').expect(201)).body);
    await call(s.key, 'post', `/orders/${id}/cancel`).expect(200);
    expect(await stockOf(s)).toEqual({ onHand: 10, reserved: 0 });
    await call(s.key, 'post', `/orders/${id}/refund`).expect(404);
  });

  it('adjusts stock once per key, and never below what orders hold', async () => {
    const s = await shop();
    await postOrder(s, 'o', orderFor(s.mug, 4)).expect(201);
    const adjust = (key: string, delta: number) =>
      call(s.key, 'post', `/variants/${s.mug}/stock-adjustments`)
        .set('Idempotency-Key', key)
        .send({ delta, note: 'Count' });
    const results = await Promise.all(Array.from({ length: 8 }, () => adjust('d1', 5)));
    expect(results.map((res) => res.status)).toEqual(Array(8).fill(201));
    expect(v1VariantSchema.parse(results[0]?.body)).toMatchObject({ onHand: 15, available: 11 });
    expect(await stockOf(s)).toEqual({ onHand: 15, reserved: 4 });
    expect(codeOf(await adjust('d2', -12).expect(409))).toBe('INSUFFICIENT_STOCK');
  });

  it('edits products and variants, and changes only what was sent', async () => {
    const s = await shop();
    await call(s.key, 'patch', `/products/${s.productId}`)
      .send({ description: 'Blue.' })
      .expect(200);
    const renamed = await call(s.key, 'patch', `/products/${s.productId}`)
      .send({ name: 'Big Mug' })
      .expect(200);
    expect(v1ProductSchema.parse(renamed.body)).toMatchObject({
      name: 'Big Mug',
      description: 'Blue.',
      status: 'active',
    });
    const priced = await call(s.key, 'patch', `/variants/${s.mug}`)
      .send({ priceMinor: 800 })
      .expect(200);
    expect(v1VariantSchema.parse(priced.body)).toMatchObject({ sku: 'MUG-1', priceMinor: 800 });

    const twice = await call(s.key, 'post', '/products')
      .send({ name: 'Mug', variant: { sku: 'mug-1', priceMinor: 1 } })
      .expect(409);
    expect(codeOf(twice)).toBe('SKU_TAKEN');
  });

  it('refuses fields it does not know, and stock through the wrong address', async () => {
    const s = await shop();
    for (const [method, path, body] of [
      ['patch', `/variants/${s.mug}`, { onHand: 5 }],
      ['patch', `/products/${s.productId}`, {}],
      ['patch', `/products/${s.productId}`, { nmae: 'x' }],
      ['post', `/orders/${s.mug}/pay`, { raeson: 'x' }],
      ['post', '/products', { name: 'x', variant: { sku: 'X', priceMinor: 1.5 } }],
    ] as const) {
      const res = await call(s.key, method, path).send(body);
      expect(res.status, `${method} ${path}`).toBe(400);
      expect(codeOf(res)).toBe('VALIDATION_FAILED');
    }
    const odd = await postOrder(s, 'k', { ...orderFor(s.mug), status: 'paid' }).expect(400);
    expect(codeOf(odd)).toBe('VALIDATION_FAILED');
  });

  it("can't touch another shop", async () => {
    const [a, b] = [await shop(), await shop()];
    const { id } = v1OrderSchema.parse((await postOrder(b, 'k').expect(201)).body);
    await call(a.key, 'post', `/orders/${id}/pay`).expect(404);
    await call(a.key, 'patch', `/products/${b.productId}`).send({ name: 'x' }).expect(404);
    await call(a.key, 'patch', `/variants/${b.mug}`).send({ priceMinor: 1 }).expect(404);
    await call(a.key, 'post', `/variants/${b.mug}/stock-adjustments`)
      .set('Idempotency-Key', 'k')
      .send({ delta: 1, note: 'x' })
      .expect(404);
    await postOrder(a, 'k2', orderFor(b.mug)).expect(400);
    expect(await stockOf(b)).toEqual({ onHand: 10, reserved: 1 });
  });
});

describe('the OpenAPI document', () => {
  interface Operation {
    operationId: string;
    responses: Record<string, unknown>;
  }
  const document = openApiDocument() as {
    paths: Record<string, Record<string, Operation>>;
    components: { schemas: Record<string, unknown> };
  };
  const described = Object.entries(document.paths).flatMap(([path, methods]) =>
    Object.entries(methods).map(([method, operation]) => ({ path, method, operation })),
  );

  it('is served without a key, and may be cached', async () => {
    const res = await request(app).get('/api/v1/openapi.json').expect(200);
    expect(res.body).toEqual(JSON.parse(JSON.stringify(document)));
    expect(res.headers['cache-control']).toBe('public, max-age=300');
  });

  it('describes exactly the routes that the real router has', () => {
    interface Layer {
      route?: { path: string; methods: Record<string, boolean> };
      handle: { stack?: Layer[] };
    }
    const outer = publicApiRouter(testAppConfig.rateLimitStore, {
      storage: null,
      paymentProvider: null,
    }) as Router & { stack: Layer[] };
    const real = (outer.stack[0]?.handle.stack ?? []).flatMap(({ route }) =>
      route === undefined
        ? []
        : Object.keys(route.methods).map(
            (method) => `${method} ${route.path.replaceAll(/:(\w+)/g, '{$1}')}`,
          ),
    );
    expect(real.length).toBeGreaterThanOrEqual(15);
    expect(described.map(({ method, path }) => `${method} ${path}`).sort()).toEqual(
      real.filter((route) => route !== 'get /openapi.json').sort(),
    );
  });

  it('has an id of its own for every operation, and no reference to nowhere', () => {
    const ids = described.map(({ operation }) => operation.operationId);
    expect(new Set(ids).size).toBe(ids.length);
    const references = [...JSON.stringify(document).matchAll(/"\$ref":"([^"]+)"/g)].map(
      ([, target]) => target?.replace('#/components/schemas/', '') ?? '',
    );
    expect(references.length).toBeGreaterThan(20);
    for (const name of references) expect(document.components.schemas).toHaveProperty(name);
  });

  it('says what errors the important requests can have', () => {
    const errors = document.paths['/orders']?.post?.responses ?? {};
    expect(Object.keys(errors).sort()).toEqual(['201', '400', '401', '403', '409', '422', '429']);
  });
});

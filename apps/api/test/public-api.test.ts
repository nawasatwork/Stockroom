// API keys (ADR 0027), the limits per shop (ADR 0028) and the reading half of the public API
// (ADR 0029), over HTTP.
import {
  API_REQUESTS_PER_DAY,
  API_REQUESTS_PER_MINUTE,
  API_SCOPES,
  apiKeysResponseSchema,
  apiKeyWithSecretSchema,
  MAX_API_KEYS,
  orderSchema,
  productSchema,
  v1ListSchema,
  v1OrderSchema,
  v1ProductSchema,
  v1ShopSchema,
  v1VariantSchema,
  type ApiKeyWithSecret,
  type ApiScope,
} from '@stockroom/shared';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose, { Types } from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { connectMongo, disconnectMongo } from '../src/db/mongo.ts';
import { settleBackgroundTasks } from '../src/lib/background.ts';
import { hashToken } from '../src/lib/secure-token.ts';
import { unscoped } from '../src/lib/tenant-context.ts';
import { ApiKeyModel } from '../src/modules/api-keys/api-key.model.ts';
import { generateApiKey } from '../src/modules/api-keys/api-key.ts';
import { findApiCaller, noteApiKeyUse } from '../src/modules/api-keys/api-keys.service.ts';
import { AuditEventModel } from '../src/modules/audit/audit.model.ts';
import { SessionModel } from '../src/modules/auth/session.model.ts';
import { ProductModel } from '../src/modules/catalogue/product.model.ts';
import { VariantModel } from '../src/modules/catalogue/variant.model.ts';
import { OrderModel } from '../src/modules/orders/order.model.ts';
import { MembershipModel } from '../src/modules/orgs/membership.model.ts';
import { OrganisationModel } from '../src/modules/orgs/organisation.model.ts';
import { UNKNOWN_KEY_LIMIT } from '../src/modules/public-api/api-auth.ts';
import { createApiLimiter } from '../src/modules/public-api/api-limit.ts';
import { ApiUsageModel } from '../src/modules/public-api/api-usage.model.ts';
import { V1_ROUTES } from '../src/modules/public-api/v1.ts';
import { UserModel } from '../src/modules/users/user.model.ts';
import { testAppConfig } from './helpers/app-config.ts';
import { captureLogger } from './helpers/capture-logger.ts';
import { createMemoryRateLimitStore } from './helpers/memory-rate-limit-store.ts';
import { startMongoReplicaSet } from './helpers/mongo.ts';
import { codeOf, orgFixtures, type TestUser } from './helpers/org-fixtures.ts';
import { describeTenantScopedModel, type ScopedModel } from './helpers/tenant-scoped-suite.ts';

const log = captureLogger();
const config = { ...testAppConfig, logger: log.logger, readinessChecks: [] };
/** A new app is a new function instance: it remembers no blocked shop or address. */
const newInstance = () => createApp(config);
const app = newInstance();
const { user, api, createOrg, addMember } = orgFixtures(app);

let replSet: MongoMemoryReplSet;
let owner: TestUser;
let admin: TestUser;
let staff: TestUser;
let outsider: TestUser;

beforeAll(async () => {
  replSet = await startMongoReplicaSet();
  await connectMongo(replSet.getUri('stockroom_public_api_test'), captureLogger().logger);
  for (const m of [UserModel, SessionModel, OrganisationModel, MembershipModel]) {
    await m.syncIndexes();
  }
  for (const m of [ProductModel, VariantModel, OrderModel]) await m.syncIndexes();
  for (const m of [ApiKeyModel, ApiUsageModel, AuditEventModel]) await m.syncIndexes();
  owner = await user('Olivia');
  admin = await user('Adam');
  staff = await user('Stella');
  outsider = await user('Oscar');
});

afterAll(async () => {
  await settleBackgroundTasks();
  await disconnectMongo();
  await replSet.stop();
});

beforeEach(async () => {
  await settleBackgroundTasks();
  await unscoped('test clean-up across shops', async () => {
    await ApiKeyModel.deleteMany({});
    await ApiUsageModel.deleteMany({});
  });
  log.lines.length = 0;
});

describeTenantScopedModel(ApiKeyModel as unknown as ScopedModel, () => ({
  name: 'Warehouse',
  prefix: 'srk_abcd',
  hash: hashToken(generateApiKey()),
  scopes: ['orders:read'],
  createdBy: new Types.ObjectId(),
  createdAt: new Date(),
}));
describeTenantScopedModel(ApiUsageModel as unknown as ScopedModel, () => ({
  recent: [],
  day: '2026-12-16',
  usedToday: 0,
  at: new Date(),
  allowed: true,
}));

// ---------------------------------------------------------------------------------------
// Fixtures

let shops = 0;

async function shop(): Promise<string> {
  shops += 1;
  const orgId = await createOrg(owner, `Api Shop ${String(shops)}`);
  await addMember(orgId, admin, 'admin');
  await addMember(orgId, staff, 'staff');
  return orgId;
}

async function makeKey(
  orgId: string,
  scopes: readonly ApiScope[] = API_SCOPES,
  more: Record<string, unknown> = {},
): Promise<ApiKeyWithSecret> {
  const res = await api(owner, 'post', `/orgs/${orgId}/api-keys`)
    .send({ name: 'Warehouse', scopes, ...more })
    .expect(201);
  return apiKeyWithSecretSchema.parse(res.body);
}

/** A request from another program: a key and nothing else. */
function v1(secret: string, path: string, instance = app) {
  return request(instance).get(`/api/v1${path}`).set('Authorization', `Bearer ${secret}`);
}

async function addProduct(orgId: string, name: string, sku: string) {
  const res = await api(owner, 'post', `/orgs/${orgId}/products`)
    .send({ name, status: 'active', variant: { sku, priceMinor: 750, onHand: 10 } })
    .expect(201);
  return productSchema.parse(res.body);
}

async function addOrder(orgId: string, variantId: string, quantity = 2) {
  const res = await api(owner, 'post', `/orgs/${orgId}/orders`)
    .send({
      customer: { name: 'Grace Customer', email: 'grace@customer.example' },
      lines: [{ variantId, quantity }],
    })
    .expect(201);
  return orderSchema.parse(res.body);
}

const dayOf = (date: Date) => date.toISOString().slice(0, 10);

/** Puts the shop's usage in the database as if its requests had come at these times. */
async function setUsage(orgId: string, agesMs: number[], usedToday = agesMs.length) {
  const now = Date.now();
  await unscoped('test set-up', () =>
    ApiUsageModel.updateOne(
      { orgId: new Types.ObjectId(orgId) },
      {
        $set: {
          recent: agesMs.map((age) => new Date(now - age)),
          day: dayOf(new Date(now)),
          usedToday,
          at: new Date(now),
          allowed: true,
        },
      },
      { upsert: true },
    ),
  );
}

const usageOf = (orgId: string) =>
  unscoped('test check', () => ApiUsageModel.findOne({ orgId: new Types.ObjectId(orgId) }).lean());

// ---------------------------------------------------------------------------------------

describe('managing API keys', () => {
  it('shows the key once and stores only its hash', async () => {
    const orgId = await shop();
    const { apiKey, secret } = await makeKey(orgId, ['orders:read']);
    expect(apiKey).toMatchObject({
      name: 'Warehouse',
      prefix: secret.slice(0, 8),
      scopes: ['orders:read'],
      createdBy: 'Olivia',
      lastUsedAt: null,
    });
    const days = (Date.parse(apiKey.expiresAt ?? '') - Date.parse(apiKey.createdAt)) / 86_400_000;
    expect(days).toBe(90);

    const listed = await api(admin, 'get', `/orgs/${orgId}/api-keys`).expect(200);
    expect(apiKeysResponseSchema.parse(listed.body).keys).toEqual([apiKey]);
    expect(JSON.stringify(listed.body)).not.toContain(secret);

    const stored = await unscoped('test check', () => ApiKeyModel.findById(apiKey.id).lean());
    expect(stored?.hash).toBe(hashToken(secret));
    expect(JSON.stringify(stored)).not.toContain(secret);

    const audited = await AuditEventModel.findOne({ orgId, action: 'api_key.created' }).lean();
    expect(audited?.meta).toMatchObject({ name: 'Warehouse', scopes: ['orders:read'] });
    expect(JSON.stringify([audited, log.lines])).not.toContain(secret);
  });

  it('lets owners and admins manage keys, and nobody else', async () => {
    const orgId = await shop();
    const { apiKey } = await makeKey(orgId);
    const path = `/orgs/${orgId}/api-keys`;
    const body = { name: 'Mine', scopes: ['orders:read'] };
    await api(admin, 'post', path).send(body).expect(201);
    for (const [who, status] of [
      [staff, 403],
      [outsider, 404],
      [undefined, 401],
    ] as const) {
      await api(who, 'get', path).expect(status);
      await api(who, 'post', path).send(body).expect(status);
      await api(who, 'delete', `${path}/${apiKey.id}`).expect(status);
    }
  });

  it('checks what is asked for', async () => {
    const orgId = await shop();
    const path = `/orgs/${orgId}/api-keys`;
    for (const body of [
      { name: ' ', scopes: ['orders:read'] },
      { name: 'x', scopes: [] },
      { name: 'x', scopes: ['orders:refund'] },
      { name: 'x', scopes: ['orders:read'], expiresInDays: 5000 },
    ]) {
      const res = await api(owner, 'post', path).send(body).expect(400);
      expect(codeOf(res)).toBe('VALIDATION_FAILED');
    }
    const forever = await makeKey(orgId, ['products:read'], { expiresInDays: null });
    expect(forever.apiKey.expiresAt).toBeNull();
  });

  it('allows ten keys, also when they are asked for at once', async () => {
    const orgId = await shop();
    const results = await Promise.all(
      Array.from({ length: MAX_API_KEYS + 3 }, () =>
        api(owner, 'post', `/orgs/${orgId}/api-keys`).send({ name: 'x', scopes: ['orders:read'] }),
      ),
    );
    expect(results.filter((res) => res.status === 201)).toHaveLength(MAX_API_KEYS);
    const refused = results.filter((res) => res.status !== 201);
    expect(refused.map(codeOf)).toEqual(Array(3).fill('API_KEY_LIMIT'));

    // Revoking one makes room.
    const first = apiKeyWithSecretSchema.parse(results.find((r) => r.status === 201)?.body);
    await api(owner, 'delete', `/orgs/${orgId}/api-keys/${first.apiKey.id}`).expect(204);
    await makeKey(orgId);
  });

  it('revokes for good, at once, and only the own keys', async () => {
    const orgId = await shop();
    const other = await shop();
    const { apiKey, secret } = await makeKey(orgId);
    await v1(secret, '/shop').expect(200);

    await api(owner, 'delete', `/orgs/${other}/api-keys/${apiKey.id}`).expect(404);
    await api(owner, 'delete', `/orgs/${orgId}/api-keys/nonsense`).expect(404);
    await v1(secret, '/shop').expect(200);

    await api(owner, 'delete', `/orgs/${orgId}/api-keys/${apiKey.id}`).expect(204);
    await v1(secret, '/shop').expect(401);
    await api(owner, 'delete', `/orgs/${orgId}/api-keys/${apiKey.id}`).expect(404);
    const listed = await api(owner, 'get', `/orgs/${orgId}/api-keys`).expect(200);
    expect(listed.body).toEqual({ keys: [] });
    expect(await AuditEventModel.countDocuments({ orgId, action: 'api_key.revoked' })).toBe(1);
  });
});

describe('signing in with a key', () => {
  it('answers missing, mistyped, unknown, revoked and expired keys alike', async () => {
    const orgId = await shop();
    const revoked = await makeKey(orgId);
    await api(owner, 'delete', `/orgs/${orgId}/api-keys/${revoked.apiKey.id}`).expect(204);
    const expired = await makeKey(orgId);
    await unscoped('test set-up', () =>
      ApiKeyModel.updateOne({ _id: expired.apiKey.id }, { expiresAt: new Date(Date.now() - 1) }),
    );
    const good = (await makeKey(orgId)).secret;

    const headers = [
      undefined,
      'Bearer',
      `Basic ${good}`,
      good,
      `Bearer ${good.slice(0, -1)}`,
      `Bearer ${generateApiKey()}`,
      `Bearer ${revoked.secret}`,
      `Bearer ${expired.secret}`,
    ];
    const bodies = new Set<string>();
    for (const header of headers) {
      const req = request(app).get('/api/v1/shop');
      const res = await (header === undefined ? req : req.set('Authorization', header));
      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toBe('Bearer');
      expect(res.headers).not.toHaveProperty('x-ratelimit-limit');
      const { requestId, ...body } = res.body as Record<string, unknown>;
      expect(requestId).toBeTypeOf('string');
      bodies.add(JSON.stringify(body));
    }
    expect(bodies.size).toBe(1);
    expect(await usageOf(orgId)).toBeNull();
    await v1(good, '/shop').expect(200);
  });

  it('keeps keys and cookies apart', async () => {
    const orgId = await shop();
    const { secret } = await makeKey(orgId);
    // A signed-in owner without a key.
    await api(owner, 'get', '/v1/shop').expect(401);
    // A key on the dashboard's routes, and a key in the address.
    const bearer = `Bearer ${secret}`;
    await request(app).get(`/api/orgs/${orgId}`).set('Authorization', bearer).expect(401);
    await request(app).get('/api/me').set('Authorization', bearer).expect(401);
    await request(app).get(`/api/v1/shop?key=${secret}&access_token=${secret}`).expect(401);
  });

  it('says nothing about which addresses exist without a key', async () => {
    await request(app).get('/api/v1/nothing-here').expect(401);
    const { secret } = await makeKey(await shop());
    await v1(secret, '/nothing-here').expect(404);
  });

  it('never logs the key', async () => {
    const { secret } = await makeKey(await shop());
    await v1(secret, '/shop').expect(200);
    await v1(secret, '/products?nonsense=1').expect(400);
    expect(log.lines.length).toBeGreaterThan(0);
    expect(JSON.stringify(log.lines)).not.toContain(secret);
    // The lookup is routine: it must not fill the log with warnings.
    const lookups = log.lines.filter((line) => line.msg === 'Unscoped tenant access');
    expect(lookups.length).toBeGreaterThan(0);
    expect(lookups.every((line) => line.level === 20)).toBe(true);
  });

  it('notes the last use at most once an hour', async () => {
    const orgId = await shop();
    const { apiKey, secret } = await makeKey(orgId);
    const lastUsed = async () => {
      await settleBackgroundTasks();
      const key = await unscoped('test check', () => ApiKeyModel.findById(apiKey.id).lean());
      return key?.lastUsedAt?.getTime();
    };
    await v1(secret, '/shop').expect(200);
    const first = await lastUsed();
    expect(first).toBeGreaterThan(Date.now() - 60_000);
    await v1(secret, '/shop').expect(200);
    expect(await lastUsed()).toBe(first);

    const caller = await findApiCaller(secret);
    if (typeof caller === 'string') throw new Error('The key should work');
    const later = new Date((first ?? 0) + 61 * 60_000);
    await noteApiKeyUse(caller, later);
    expect(await lastUsed()).toBe(later.getTime());
  });

  it('limits made-up keys per address, without harm to others', async () => {
    const rateLimitStore = createMemoryRateLimitStore();
    const limited = createApp({ ...config, rateLimitStore });
    const orgId = await shop();
    const old = await makeKey(orgId);
    await api(owner, 'delete', `/orgs/${orgId}/api-keys/${old.apiKey.id}`).expect(204);
    const good = await makeKey(orgId);
    const from = (ip: string, secret: string) =>
      v1(secret, '/shop', limited).set('X-Forwarded-For', ip);

    // A forgotten script with a revoked key, and typing mistakes, don't count.
    for (let i = 0; i < UNKNOWN_KEY_LIMIT.limit + 5; i += 1) {
      await from('203.0.113.7', old.secret).expect(401);
      await from('203.0.113.7', 'srk_mistyped').expect(401);
    }
    await from('203.0.113.7', good.secret).expect(200);

    for (let i = 0; i < UNKNOWN_KEY_LIMIT.limit; i += 1) {
      await from('203.0.113.7', generateApiKey()).expect(401);
    }
    const refused = await from('203.0.113.7', generateApiKey()).expect(429);
    expect(codeOf(refused)).toBe('RATE_LIMITED');
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(500);
    await from('198.51.100.9', good.secret).expect(200);

    // From now on this instance answers by itself: no Redis command, no database query.
    const hits = await rateLimitStore.peek(`${UNKNOWN_KEY_LIMIT.name}:203.0.113.7`);
    const queries = await countQueries(() => from('203.0.113.7', generateApiKey()).expect(429));
    expect(queries).toEqual([]);
    expect((await rateLimitStore.peek(`${UNKNOWN_KEY_LIMIT.name}:203.0.113.7`)).count).toBe(
      hits.count,
    );
  });
});

/** The database calls made while `run` is running: "apiUsage.findOneAndUpdate". */
async function countQueries(run: () => PromiseLike<unknown>): Promise<string[]> {
  await settleBackgroundTasks();
  const calls: string[] = [];
  mongoose.set('debug', (collection: string, method: string) => {
    calls.push(`${collection}.${method}`);
  });
  try {
    await run();
    await settleBackgroundTasks();
  } finally {
    mongoose.set('debug', false);
  }
  return calls;
}

describe('the limits of a shop (ADR 0028)', () => {
  it('says how much is left, and counts all keys of the shop together', async () => {
    const orgId = await shop();
    const a = await makeKey(orgId);
    const b = await makeKey(orgId);
    const first = await v1(a.secret, '/shop').expect(200);
    expect(first.headers).toMatchObject({
      'x-ratelimit-limit': '60',
      'x-ratelimit-remaining': '59',
      'x-ratelimit-reset': '60',
    });
    const second = await v1(b.secret, '/shop').expect(200);
    expect(second.headers['x-ratelimit-remaining']).toBe('58');

    const other = await makeKey(await shop());
    const third = await v1(other.secret, '/shop').expect(200);
    expect(third.headers['x-ratelimit-remaining']).toBe('59');
  });

  it('lets exactly the rest through when 50 requests come at once, the first ones included', async () => {
    const orgId = await shop();
    const { secret } = await makeKey(orgId);
    // Each request on its own instance: what they share is the database.
    const instances = Array.from({ length: 5 }, newInstance);
    const burst = () =>
      Promise.all(
        Array.from({ length: 50 }, (_, i) => v1(secret, '/shop', instances[i % instances.length])),
      );
    expect((await burst()).map((res) => res.status)).toEqual(Array(50).fill(200));
    const statuses = (await burst()).map((res) => res.status);
    expect(statuses.filter((status) => status === 200)).toHaveLength(10);
    expect(statuses.filter((status) => status === 429)).toHaveLength(40);
    const usage = await usageOf(orgId);
    expect(usage?.recent).toHaveLength(API_REQUESTS_PER_MINUTE);
    expect(usage?.usedToday).toBe(API_REQUESTS_PER_MINUTE);
  });

  it('has no edge of a minute where twice as much fits through', async () => {
    const orgId = await shop();
    const take = () => createApiLimiter().take(new Types.ObjectId(orgId));

    // 60 requests, all 55 seconds ago. Fixed windows would have started again by now in
    // 55 of 60 cases, and the estimate from two counters would let 5 of every 6 through.
    await setUsage(orgId, Array<number>(60).fill(55_000));
    const refused = await take();
    expect(refused).toMatchObject({ allowed: false, limit: 60, remaining: 0 });
    expect(refused.resetInMs).toBeGreaterThan(3000);
    expect(refused.resetInMs).toBeLessThanOrEqual(5000);

    // As soon as one of them is a minute old, one more fits, and only one.
    await setUsage(orgId, [60_001, ...Array<number>(59).fill(30_000)]);
    expect(await take()).toMatchObject({ allowed: true, remaining: 0 });
    expect(await take()).toMatchObject({ allowed: false });
  });

  it('answers 429 with the wait, and then without asking the database', async () => {
    const orgId = await shop();
    const { secret } = await makeKey(orgId);
    await setUsage(orgId, Array<number>(60).fill(20_000), 200);
    const refused = await v1(secret, '/products').expect(429);
    expect(codeOf(refused)).toBe('RATE_LIMITED');
    const wait = Number(refused.headers['retry-after']);
    expect(wait).toBeGreaterThan(35);
    expect(wait).toBeLessThanOrEqual(40);
    expect(refused.headers).toMatchObject({
      'x-ratelimit-limit': '60',
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': String(wait),
    });

    // Only the key is looked up, because it says which shop this is.
    const queries = await countQueries(() => v1(secret, '/products').expect(429));
    expect(queries).toEqual(['apiKeys.findOne']);
    // Refused requests aren't counted.
    expect((await usageOf(orgId))?.usedToday).toBe(200);
  });

  it('stops at the daily quota until midnight UTC, and starts again the next day', async () => {
    const orgId = await shop();
    const take = () => createApiLimiter().take(new Types.ObjectId(orgId));
    await setUsage(orgId, [], API_REQUESTS_PER_DAY - 1);
    expect(await take()).toMatchObject({ allowed: true, limit: 5000, remaining: 0 });
    const refused = await take();
    expect(refused).toMatchObject({ allowed: false, limit: 5000, remaining: 0 });
    const midnight = new Date().setUTCHours(24, 0, 0, 0) - Date.now();
    expect(Math.abs(refused.resetInMs - midnight)).toBeLessThan(5000);

    await unscoped('test set-up', () =>
      ApiUsageModel.updateOne(
        { orgId: new Types.ObjectId(orgId) },
        { $set: { day: dayOf(new Date(Date.now() - 86_400_000)), recent: [] } },
      ),
    );
    expect(await take()).toMatchObject({ allowed: true, limit: 60, remaining: 59 });
    expect((await usageOf(orgId))?.usedToday).toBe(1);
  });
});

describe('reading through /api/v1 (ADR 0029)', () => {
  it('refuses every route to a key without its permission', async () => {
    const orgId = await shop();
    const withScopes = async (scopes: ApiScope[]) => (await makeKey(orgId, scopes)).secret;
    const only = new Map<ApiScope, string>();
    for (const scope of API_SCOPES) only.set(scope, await withScopes([scope]));
    expect(V1_ROUTES.length).toBeGreaterThanOrEqual(14);
    for (const { method, path, scope } of V1_ROUTES) {
      // More requests than a shop may make in a minute.
      await unscoped('test clean-up', () => ApiUsageModel.deleteMany({}));
      const address = path.replace(':id', new Types.ObjectId().toString());
      for (const granted of API_SCOPES) {
        const res = await request(app)
          [method](`/api/v1${address}`)
          .set('Authorization', `Bearer ${only.get(granted) ?? ''}`);
        if (scope === null || scope === granted) {
          expect([200, 400, 404], `${granted}: ${method} ${path}`).toContain(res.status);
        } else {
          expect(res.status, `${granted}: ${method} ${path}`).toBe(403);
          expect(codeOf(res)).toBe('INSUFFICIENT_SCOPE');
          expect((res.body as { detail: string }).detail).toContain(scope);
        }
      }
    }
  });

  it('describes the shop to any key', async () => {
    const orgId = await shop();
    const { secret } = await makeKey(orgId, ['orders:read']);
    const res = await v1(secret, '/shop').expect(200);
    expect(v1ShopSchema.parse(res.body)).toMatchObject({ id: orgId, currency: 'USD', open: false });
    expect(Object.keys(res.body as object)).toEqual(['id', 'name', 'slug', 'currency', 'open']);
  });

  it('lists products page by page, with filters, and finds a variant by its SKU', async () => {
    const orgId = await shop();
    for (const n of [1, 2, 3]) await addProduct(orgId, `Mug ${String(n)}`, `MUG-${String(n)}`);
    const { secret } = await makeKey(orgId, ['products:read']);
    const list = async (query: string) => {
      const res = await v1(secret, `/products${query}`).expect(200);
      return v1ListSchema(v1ProductSchema).parse(res.body);
    };

    const first = await list('?limit=2');
    expect(first.data.map((p) => p.name)).toEqual(['Mug 3', 'Mug 2']);
    const rest = await list(`?limit=2&cursor=${first.nextCursor ?? ''}`);
    expect(rest.data.map((p) => p.name)).toEqual(['Mug 1']);
    expect(rest.nextCursor).toBeNull();
    expect((await list('?q=mug-2')).data.map((p) => p.name)).toEqual(['Mug 2']);
    expect((await list('?status=archived')).data).toEqual([]);

    const id = first.data[0]?.id ?? '';
    const one = await v1(secret, `/products/${id}`).expect(200);
    expect(v1ProductSchema.parse(one.body)).toEqual(first.data[0]);

    const bySku = await v1(secret, '/variants?sku=mug-1').expect(200);
    const found = v1ListSchema(v1VariantSchema).parse(bySku.body);
    expect(found.data).toMatchObject([{ sku: 'MUG-1', priceMinor: 750, available: 10 }]);
    const none = await v1(secret, '/variants?sku=mug').expect(200);
    expect(none.body).toEqual({ data: [], nextCursor: null });
  });

  it('lists orders with their lines, but without names of staff or payment details', async () => {
    const orgId = await shop();
    const product = await addProduct(orgId, 'Mug', 'MUG-1');
    const variantId = product.variants[0]?.id ?? '';
    const orders = [];
    for (let i = 0; i < 3; i += 1) orders.push(await addOrder(orgId, variantId));
    await api(owner, 'post', `/orgs/${orgId}/orders/${orders[0]?.id ?? ''}/transitions`)
      .send({ to: 'paid', reason: 'bank transfer' })
      .expect(200);
    const { secret } = await makeKey(orgId, ['orders:read']);
    const list = async (query: string) => {
      const res = await v1(secret, `/orders${query}`).expect(200);
      expect(JSON.stringify(res.body)).not.toMatch(/Olivia|bank transfer|history|payment/);
      return v1ListSchema(v1OrderSchema).parse(res.body);
    };

    const first = await list('?limit=2');
    expect(first.data.map((o) => o.number)).toEqual([1003, 1002]);
    expect(first.data[0]).toMatchObject({
      customer: { name: 'Grace Customer', email: 'grace@customer.example' },
      totalMinor: 1500,
      lines: [{ sku: 'MUG-1', quantity: 2, unitPriceMinor: 750 }],
    });
    const rest = await list(`?limit=2&cursor=${first.nextCursor ?? ''}`);
    expect(rest).toMatchObject({ data: [{ number: 1001, status: 'paid' }], nextCursor: null });
    expect((await list('?status=paid')).data.map((o) => o.number)).toEqual([1001]);

    const one = await v1(secret, `/orders/${orders[1]?.id ?? ''}`).expect(200);
    expect(one.body).toEqual(first.data[1]);
  });

  it('refuses a filter it does not know instead of ignoring it', async () => {
    const { secret } = await makeKey(await shop());
    for (const path of [
      '/orders?stauts=paid',
      '/orders?status=lost',
      '/orders?cursor=abc',
      '/products?limit=1000',
      '/products?cursor=abc',
      '/variants',
    ]) {
      const res = await v1(secret, path);
      expect(res.status, path).toBe(400);
      expect(codeOf(res)).toBe('VALIDATION_FAILED');
    }
  });

  it("finds nothing of another shop's", async () => {
    const orgId = await shop();
    const product = await addProduct(orgId, 'Mug', 'MUG-1');
    const order = await addOrder(orgId, product.variants[0]?.id ?? '');
    const { secret } = await makeKey(await shop());
    await v1(secret, `/products/${product.id}`).expect(404);
    await v1(secret, `/orders/${order.id}`).expect(404);
    await v1(secret, '/orders/nonsense').expect(404);
    for (const path of ['/products', '/orders', '/variants?sku=MUG-1']) {
      const res = await v1(secret, path).expect(200);
      expect(res.body).toEqual({ data: [], nextCursor: null });
    }
  });
});

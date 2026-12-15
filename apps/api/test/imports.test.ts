// Catalogue imports over HTTP (ADR 0026): check, confirm, apply in parts, and what keeps
// them safe: each row once, stock against running orders, one import at a time, and roles.
import {
  importRowsResponseSchema,
  importSchema,
  importsResponseSchema,
  problemDetailsSchema,
  productsResponseSchema,
  startImportResponseSchema,
  type Import,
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
import { sweepStoredObjects } from '../src/modules/catalogue/images.service.ts';
import { ProductModel } from '../src/modules/catalogue/product.model.ts';
import { StockMovementModel } from '../src/modules/catalogue/stock-movement.model.ts';
import { StoredObjectModel } from '../src/modules/catalogue/stored-object.model.ts';
import { VariantModel } from '../src/modules/catalogue/variant.model.ts';
import {
  createImportApplyHandler,
  createImportCheckHandler,
} from '../src/modules/imports/import-jobs.ts';
import { ImportModel, ImportRowModel } from '../src/modules/imports/import.model.ts';
import { createJobHandlers } from '../src/modules/jobs/handlers.ts';
import { JobModel } from '../src/modules/jobs/job.model.ts';
import { createJobs } from '../src/modules/jobs/jobs.service.ts';
import type { JobQueue } from '../src/modules/jobs/queue.ts';
import { createJobRunner, LEASE_MS } from '../src/modules/jobs/runner.ts';
import { MembershipModel } from '../src/modules/orgs/membership.model.ts';
import { OrganisationModel } from '../src/modules/orgs/organisation.model.ts';
import { UserModel } from '../src/modules/users/user.model.ts';
import { createWebhookSender } from '../src/modules/webhooks/sender.ts';
import { TEST_APP_ORIGIN, testAppConfig } from './helpers/app-config.ts';
import { captureLogger } from './helpers/capture-logger.ts';
import { createMemoryMailer } from './helpers/memory-mailer.ts';
import { unlimitedRateLimitStore } from './helpers/memory-rate-limit-store.ts';
import { createMemoryStorage } from './helpers/memory-storage.ts';
import { startMongoReplicaSet } from './helpers/mongo.ts';
import { codeOf, orgFixtures, type TestUser } from './helpers/org-fixtures.ts';
import { describeTenantScopedModel, type ScopedModel } from './helpers/tenant-scoped-suite.ts';

const storage = createMemoryStorage();
// The tests decide when jobs run: the bell does nothing.
const queue: JobQueue = { ring: () => Promise.resolve() };
const { logger } = captureLogger();
const app = createApp({
  ...{ ...testAppConfig, storage, logger, jobQueue: queue, readinessChecks: [] },
});
const { user, api, createOrg, addMember } = orgFixtures(app);

/** How far ahead of the real time the runner's clock is. */
let skipped = 0;
/** 0: every job hands on to the next after one batch. */
let budgetMs: number | undefined;

function runnerWith(changes: Partial<ReturnType<typeof createJobHandlers>> = {}) {
  const handlers = createJobHandlers({
    ...{ queue, storage, secretBox: null, webhookSender: createWebhookSender() },
    ...{ mailer: createMemoryMailer(), appOrigin: TEST_APP_ORIGIN },
    rateLimitStore: unlimitedRateLimitStore,
  });
  const apply = createImportApplyHandler({
    jobs: createJobs(queue),
    ...(budgetMs === undefined ? {} : { budgetMs }),
  });
  return createJobRunner({
    ...{ queue, logger, now: () => new Date(Date.now() + skipped) },
    handlers: { ...handlers, 'import.apply': apply, ...changes },
  });
}
const work = () => runnerWith().runDue();

let replSet: MongoMemoryReplSet;

beforeAll(async () => {
  replSet = await startMongoReplicaSet();
  await connectMongo(replSet.getUri('stockroom_imports_test'), logger);
  for (const m of [UserModel, SessionModel, OrganisationModel, MembershipModel, JobModel]) {
    await m.syncIndexes();
  }
  for (const m of [ProductModel, VariantModel, StockMovementModel, StoredObjectModel]) {
    await m.syncIndexes();
  }
  await ImportModel.syncIndexes();
  await ImportRowModel.syncIndexes();
});

afterAll(async () => {
  await disconnectMongo();
  await replSet.stop();
});

beforeEach(async () => {
  skipped = 0;
  budgetMs = undefined;
  storage.objects.clear();
  storage.setDown(false);
  await UserModel.deleteMany({});
  await SessionModel.deleteMany({});
  await OrganisationModel.deleteMany({});
  await MembershipModel.deleteMany({});
  await JobModel.deleteMany({});
  await AuditEventModel.deleteMany({});
  await unscoped('test clean-up across shops', async () => {
    await ProductModel.deleteMany({});
    await VariantModel.deleteMany({});
    await StockMovementModel.deleteMany({});
    await StoredObjectModel.deleteMany({});
    await ImportModel.deleteMany({});
    await ImportRowModel.deleteMany({});
  });
});

describeTenantScopedModel(ImportModel as unknown as ScopedModel, () => ({
  ...{ fileName: 'a.csv', size: 1, fileKey: 'x', currency: 'USD', status: 'done' },
  ...{ startedBy: new Types.ObjectId(), createdAt: new Date() },
}));
let rowNumber = 0;
describeTenantScopedModel(ImportRowModel as unknown as ScopedModel, () => ({
  ...{ importId: new Types.ObjectId(), row: (rowNumber += 1), action: 'error' },
  createdAt: new Date(),
}));

// ---------------------------------------------------------------------------------------

interface Shop {
  owner: TestUser;
  orgId: string;
}

async function shop(name = 'Alice'): Promise<Shop> {
  const owner = await user(name);
  return { owner, orgId: await createOrg(owner, `${name}'s shop`) };
}

const inShop = <T>(s: Shop, fn: (orgId: Types.ObjectId) => Promise<T>) => {
  const orgId = new Types.ObjectId(s.orgId);
  return withTenant(orgId, () => fn(orgId));
};

const csv = (...lines: string[]) => `${lines.join('\n')}\n`;

/** Starts an import and puts the file in storage, as the dashboard does. */
async function upload(s: Shop, text: string, fileName = 'products.csv'): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const res = await api(s.owner, 'post', `/orgs/${s.orgId}/imports`)
    .send({ fileName, size: bytes.length })
    .expect(201);
  const started = startImportResponseSchema.parse(res.body);
  expect(storage.upload(started.upload.url, bytes, started.upload.contentType)).toBe(200);
  return started.import.id;
}

async function get(s: Shop, id: string): Promise<Import> {
  const res = await api(s.owner, 'get', `/orgs/${s.orgId}/imports/${id}`).expect(200);
  return importSchema.parse(res.body);
}

const post = (s: Shop, id: string, step: 'check' | 'apply' | 'cancel') =>
  api(s.owner, 'post', `/orgs/${s.orgId}/imports/${id}/${step}`).send({});

async function checked(s: Shop, text: string, fileName?: string): Promise<Import> {
  const id = await upload(s, text, fileName);
  await post(s, id, 'check').expect(202);
  await work();
  return get(s, id);
}

async function imported(s: Shop, text: string, fileName?: string): Promise<Import> {
  const { id } = await checked(s, text, fileName);
  await post(s, id, 'apply').expect(202);
  await work();
  return get(s, id);
}

async function rows(s: Shop, id: string, query = '') {
  const res = await api(s.owner, 'get', `/orgs/${s.orgId}/imports/${id}/rows${query}`);
  return importRowsResponseSchema.parse(res.body);
}

async function products(s: Shop): Promise<Product[]> {
  const res = await api(s.owner, 'get', `/orgs/${s.orgId}/products?sort=name&limit=100`);
  return productsResponseSchema.parse(res.body).products;
}

const variantOf = (s: Shop, sku: string) =>
  inShop(s, (orgId) => VariantModel.findOne({ orgId, skuKey: sku.toLowerCase() }).orFail());

const many = (count: number) =>
  csv(
    'sku,name,price',
    ...Array.from({ length: count }, (_, i) => `S-${String(i)},P ${String(i)},1`),
  );

// ---------------------------------------------------------------------------------------

describe('importing a file', () => {
  it('shows what would happen, changes nothing, and does it once confirmed', async () => {
    const s = await shop();
    await imported(s, csv('sku,name,price,stock,status', 'MUG,Mug,5.00,10,active'));

    const ready = await checked(
      s,
      csv(
        'sku,name,variant,price,stock,status,Colour',
        'mug,,,6.00,12,,blue',
        'TEE-S,T-shirt,S,20,3,active,',
        'TEE-M,T-shirt,M,20,,,',
        'BAD,Bad,,free,,,',
      ),
    );
    expect(ready).toMatchObject({
      ...{ status: 'ready', ignoredColumns: ['Colour'], startedBy: 'Alice' },
      counts: { new_product: 1, new_variant: 1, update: 1, unchanged: 0, error: 1 },
      progress: { applied: 0, failed: 0, total: 3 },
    });
    const preview = await rows(s, ready.id);
    expect(preview.rows[0]).toMatchObject({
      ...{ row: 2, sku: 'mug', name: 'Mug', action: 'update', result: null },
      changes: [
        { column: 'price', from: '5.00', to: '6.00' },
        { column: 'stock', from: '10', to: '12' },
      ],
    });
    expect((await rows(s, ready.id, '?show=problems')).rows).toMatchObject([
      { row: 5, problems: [{ column: 'price', message: 'Enter an amount like 19.99' }] },
    ]);
    expect(await products(s)).toHaveLength(1);
    expect((await variantOf(s, 'MUG')).onHand).toBe(10);

    await post(s, ready.id, 'apply').expect(202);
    await work();
    expect(await get(s, ready.id)).toMatchObject({
      ...{ status: 'done', progress: { applied: 3, failed: 0, total: 3 } },
    });
    const [mug, tee] = await products(s);
    expect(mug).toMatchObject({ name: 'Mug', variants: [{ priceMinor: 600, onHand: 12 }] });
    expect(tee).toMatchObject({
      ...{ name: 'T-shirt', status: 'active' },
      variants: [
        { sku: 'TEE-S', title: 'S', priceMinor: 2000, onHand: 3, position: 0 },
        { sku: 'TEE-M', title: 'M', onHand: 0, position: 1 },
      ],
    });
    // The ledger says where the stock came from, and who confirmed it.
    const entries = await inShop(s, (orgId) => StockMovementModel.find({ orgId }).sort({ _id: 1 }));
    expect(entries.map((e) => [e.reason, e.onHandDelta, e.note])).toEqual([
      ['import', 10, 'Import of products.csv'],
      ['import', 2, 'Import of products.csv'],
      ['import', 3, 'Import of products.csv'],
    ]);
    expect(entries[0]?.actorUserId?.toString()).toBe(s.owner.id);
    expect(await AuditEventModel.countDocuments({ action: 'import.applied' })).toBe(2);
    // Search finds an imported product like any other.
    const found = await api(s.owner, 'get', `/orgs/${s.orgId}/products?q=shirt`).expect(200);
    expect(productsResponseSchema.parse(found.body).products).toHaveLength(1);
  });

  it('finds nothing to change in the same file a second time', async () => {
    const s = await shop();
    const file = csv('sku,name,price,stock', 'A,Apple,1,5', 'B,Apple,2,5', 'C,Pear,3,');
    await imported(s, file);
    const again = await checked(s, file);
    expect(again.counts).toMatchObject({ new_product: 0, new_variant: 0, update: 0, unchanged: 3 });
    const res = await post(s, again.id, 'apply').expect(409);
    expect(codeOf(res)).toBe('IMPORT_NOT_READY');
  });

  it('says why a file cannot be used', async () => {
    const s = await shop();
    const failed = await checked(s, csv('article', 'A'));
    expect(failed).toMatchObject({ status: 'failed', counts: null });
    expect(failed.problem).toMatch(/"sku"/);
    // It doesn't stand in the way of the next one.
    expect((await checked(s, csv('sku,name,price', 'A,Apple,1'))).status).toBe('ready');
  });

  it('reads prices in the currency of the shop', async () => {
    const s = await shop();
    const path = `/orgs/${s.orgId}`;
    await api(s.owner, 'patch', path).send({ currency: 'JPY' }).expect(200);
    const ready = await checked(s, csv('sku,name,price', 'A,Apple,150', 'B,Pear,1.50'));
    expect(ready.counts).toMatchObject({ new_product: 1, error: 1 });

    // Changed between the check and the confirmation: the prices would mean something else.
    await api(s.owner, 'patch', path).send({ currency: 'USD' }).expect(200);
    const res = await post(s, ready.id, 'apply').expect(409);
    expect(problemDetailsSchema.parse(res.body).detail).toMatch(/currency has changed/);
  });

  it('pages through the rows', async () => {
    const s = await shop();
    const { id } = await checked(s, many(5));
    const first = await rows(s, id, '?limit=3');
    expect(first.rows.map((r) => r.row)).toEqual([2, 3, 4]);
    expect(first.nextAfter).toBe(4);
    const second = await rows(s, id, '?limit=3&after=4');
    expect(second.rows.map((r) => r.row)).toEqual([5, 6]);
    expect(second.nextAfter).toBeNull();
  });
});

describe('when the shop changes between the check and the import', () => {
  it('sells on without the stock being set back', async () => {
    const s = await shop();
    await imported(s, csv('sku,name,price,stock', 'A,Apple,1,10'));
    // Only the price differs: the file's 10 is what the shop has.
    const ready = await checked(s, csv('sku,price,stock', 'A,2,10'));
    await inShop(s, (orgId) =>
      VariantModel.updateOne({ orgId, skuKey: 'a' }, { $set: { onHand: 7 } }),
    );
    await post(s, ready.id, 'apply').expect(202);
    await work();
    expect(await variantOf(s, 'A')).toMatchObject({ priceMinor: 200, onHand: 7 });
  });

  it('reports the rows that do not fit any more, and applies the others', async () => {
    const s = await shop();
    await imported(s, csv('sku,name,price,stock', 'A,Apple,1,10', 'B,Pear,1,10', 'C,Fig,1,10'));
    const { id } = await checked(
      s,
      csv('sku,name,price,stock', 'A,,,2', 'B,,9,', 'C,,,1', 'D,Date,1,'),
    );
    const now = new Date();
    await inShop(s, async (orgId) => {
      await VariantModel.updateOne({ orgId, skuKey: 'a' }, { $set: { reserved: 4 } });
      await VariantModel.updateOne({ orgId, skuKey: 'b' }, { $set: { archivedAt: now } });
    });
    await api(s.owner, 'post', `/orgs/${s.orgId}/products`)
      .send({ name: 'Date', variant: { sku: 'D', priceMinor: 100 } })
      .expect(201);

    await post(s, id, 'apply').expect(202);
    await work();
    expect(await get(s, id)).toMatchObject({
      ...{ status: 'done', progress: { applied: 1, failed: 3, total: 4 } },
    });
    const { rows: failed } = await rows(s, id, '?show=problems');
    expect(failed.map((r) => [r.sku, r.result, r.problems[0]?.message])).toEqual([
      ['A', 'failed', "4 are reserved for pending orders, so the stock can't be lower."],
      ['B', 'failed', 'This variant was archived after the check.'],
      ['D', 'failed', 'This SKU was added to the shop after the check.'],
    ]);
    expect((await variantOf(s, 'A')).onHand).toBe(10);
    expect((await variantOf(s, 'C')).onHand).toBe(1);
    // The refused row left no empty product behind.
    expect((await products(s)).filter((p) => p.name === 'Date')).toHaveLength(1);
  });

  it('refuses a check that is more than a day old, and makes room for a new one', async () => {
    const s = await shop();
    const old = await checked(s, csv('sku,name,price', 'A,Apple,1'));
    const dayAgo = new Date(Date.now() - 25 * 3_600_000);
    await inShop(s, (orgId) =>
      ImportModel.updateOne({ orgId, _id: old.id }, { $set: { checkedAt: dayAgo } }),
    );
    expect(codeOf(await post(s, old.id, 'apply'))).toBe('IMPORT_NOT_READY');
    await upload(s, csv('sku', 'A'));
    expect((await get(s, old.id)).status).toBe('cancelled');
    expect((await rows(s, old.id)).rows).toEqual([]);
  });
});

describe('in parts', () => {
  it('hands on from job to job until all rows are done, each once', async () => {
    const s = await shop();
    const { id } = await checked(s, many(250));
    budgetMs = 0;
    await post(s, id, 'apply').expect(202);
    await work();
    expect(await get(s, id)).toMatchObject({
      ...{ status: 'done', progress: { applied: 250, failed: 0, total: 250 } },
    });
    // 100, 100, 50, and one that finds nothing left.
    expect(await JobModel.countDocuments({ type: 'import.apply', status: 'done' })).toBe(4);
    expect(await inShop(s, (orgId) => ProductModel.countDocuments({ orgId }))).toBe(250);
  });

  it('goes on after a crash without applying a row again', async () => {
    const s = await shop();
    await imported(s, csv('sku,name,price,stock', 'A,Apple,1,10', 'B,Pear,1,10'));
    const { id } = await checked(s, csv('sku,stock', 'A,20', 'B,20'));
    await post(s, id, 'apply').expect(202);

    // A worker that applied row A, and died.
    await JobModel.updateOne(
      { type: 'import.apply', status: 'pending' },
      { $set: { status: 'running', attempt: 1, leaseUntil: new Date(Date.now() + LEASE_MS) } },
    );
    await inShop(s, async (orgId) => {
      await ImportRowModel.updateOne(
        { orgId, importId: id, sku: 'A' },
        { $set: { result: 'applied' } },
      );
      // 20 arrived, and 5 were sold since.
      await VariantModel.updateOne({ orgId, skuKey: 'a' }, { $set: { onHand: 15 } });
    });
    await work();
    expect((await get(s, id)).status).toBe('applying');
    skipped = LEASE_MS + 1000;
    await work();
    expect((await get(s, id)).progress).toEqual({ applied: 2, failed: 0, total: 2 });
    expect((await variantOf(s, 'A')).onHand).toBe(15);
    expect((await variantOf(s, 'B')).onHand).toBe(20);
  });

  it('lets two workers at once apply each row only once', async () => {
    const s = await shop();
    const { id } = await checked(s, csv('sku,name,price,stock', 'A,Apple,1,5', 'B,Apple,1,5'));
    await post(s, id, 'apply').expect(202);
    const payload = { orgId: s.orgId, importId: id, run: 1, part: 1 };
    const handler = createImportApplyHandler({ jobs: createJobs(queue) });
    const job = { id: 'x', attempt: 1, secret: null };
    await inShop(s, () => Promise.all([handler.run(payload, job), handler.run(payload, job)]));
    expect((await get(s, id)).progress).toEqual({ applied: 2, failed: 0, total: 2 });
    expect(await inShop(s, (orgId) => StockMovementModel.countDocuments({ orgId }))).toBe(2);
  });

  it('stops when our side keeps failing, and can be continued', async () => {
    const s = await shop();
    const { id } = await checked(s, many(3));
    await post(s, id, 'apply').expect(202);
    const real = createImportApplyHandler({ jobs: createJobs(queue) });
    const broken = { ...real, run: () => Promise.reject(new Error('database gone')) };
    for (let i = 0; i < 5; i += 1) {
      await runnerWith({ 'import.apply': broken }).runDue();
      skipped += 10 * 60_000;
    }
    const stopped = await get(s, id);
    expect(stopped).toMatchObject({ status: 'stopped', finishedAt: null });
    expect(stopped.problem).toMatch(/our side/);

    await post(s, id, 'apply').expect(202);
    await work();
    expect(await get(s, id)).toMatchObject({ status: 'done', problem: null });
    expect(await products(s)).toHaveLength(3);
  });

  it('says so when the file cannot be read from storage', async () => {
    const s = await shop();
    const id = await upload(s, many(1));
    await post(s, id, 'check').expect(202);
    storage.setDown(true);
    for (let i = 0; i < 3; i += 1) {
      await work();
      skipped += 10 * 60_000;
    }
    expect(await get(s, id)).toMatchObject({ status: 'failed' });
    expect((await get(s, id)).problem).toMatch(/our side/);
  });
});

describe('one at a time', () => {
  it('waits for an open import, which can be cancelled', async () => {
    const s = await shop();
    const ready = await checked(s, many(1));
    const start = () =>
      api(s.owner, 'post', `/orgs/${s.orgId}/imports`).send({ fileName: 'b.csv', size: 10 });
    const refused = await start().expect(409);
    expect(codeOf(refused)).toBe('IMPORT_IN_PROGRESS');
    await post(s, ready.id, 'cancel').expect(204);
    expect((await get(s, ready.id)).status).toBe('cancelled');
    expect((await rows(s, ready.id)).rows).toEqual([]);
    expect(codeOf(await post(s, ready.id, 'apply'))).toBe('IMPORT_NOT_READY');
    await start().expect(201);
    // Started, never uploaded: the next one takes its place.
    await start().expect(201);
  });

  it('applies once, however often it is confirmed', async () => {
    const s = await shop();
    const { id } = await checked(s, many(2));
    const answers = await Promise.all([1, 2, 3].map(() => post(s, id, 'apply')));
    expect(answers.map((res) => res.status).sort()).toEqual([202, 409, 409]);
    expect(codeOf(await post(s, id, 'cancel'))).toBe('IMPORT_NOT_READY');
    // Nor can the currency change while products are on their way.
    const res = await api(s.owner, 'patch', `/orgs/${s.orgId}`).send({ currency: 'EUR' });
    expect(codeOf(res)).toBe('CURRENCY_LOCKED');
    await work();
    expect(await products(s)).toHaveLength(2);
  });

  it('drops the result of a check that was cancelled meanwhile', async () => {
    const s = await shop();
    const id = await upload(s, many(1));
    await post(s, id, 'check').expect(202);
    await post(s, id, 'cancel').expect(204);
    const handler = createImportCheckHandler({ storage });
    const job = { id: 'x', attempt: 1, secret: null };
    await inShop(s, () => handler.run({ orgId: s.orgId, importId: id }, job));
    expect((await get(s, id)).status).toBe('cancelled');
  });
});

describe('the uploaded file', () => {
  it('must be there, complete, and small enough', async () => {
    const s = await shop();
    const path = `/orgs/${s.orgId}/imports`;
    for (const size of [0, 5 * 1024 * 1024 + 1]) {
      await api(s.owner, 'post', path).send({ fileName: 'a.csv', size }).expect(400);
    }
    const res = await api(s.owner, 'post', path).send({ fileName: 'a.csv', size: 10 }).expect(201);
    const { import: started } = startImportResponseSchema.parse(res.body);
    expect(codeOf(await post(s, started.id, 'check'))).toBe('UPLOAD_INVALID');
  });

  it('is deleted by the sweep, and only then', async () => {
    const s = await shop();
    await checked(s, many(1));
    expect(storage.objects.size).toBe(1);
    await sweepStoredObjects(storage, new Date(Date.now() + 60 * 60_000));
    expect(storage.objects.size).toBe(1);
    await sweepStoredObjects(storage, new Date(Date.now() + 3 * 60 * 60_000));
    expect(storage.objects.size).toBe(0);
  });

  it('cannot be uploaded without storage', async () => {
    const bare = createApp({ ...testAppConfig, logger, readinessChecks: [] });
    const other = orgFixtures(bare);
    const owner = await other.user('Nora');
    const orgId = await other.createOrg(owner);
    const list = await other.api(owner, 'get', `/orgs/${orgId}/imports`).expect(200);
    expect(importsResponseSchema.parse(list.body)).toEqual({ available: false, imports: [] });
    const body = { fileName: 'a.csv', size: 10 };
    await other.api(owner, 'post', `/orgs/${orgId}/imports`).send(body).expect(503);
  });
});

describe('who may', () => {
  it('lets owners and admins in, not staff, and hides other shops', async () => {
    const s = await shop();
    const { id } = await checked(s, many(1));
    const other = await shop('Bob');
    const admin = await user('Ada');
    const staff = await user('Sam');
    await addMember(s.orgId, admin, 'admin');
    await addMember(s.orgId, staff, 'staff');
    const path = `/orgs/${s.orgId}/imports`;
    const calls = [
      ['get', path],
      ['post', path],
      ['get', `${path}/${id}`],
      ['get', `${path}/${id}/rows`],
      ['post', `${path}/${id}/check`],
      ['post', `${path}/${id}/apply`],
      ['post', `${path}/${id}/cancel`],
    ] as const;
    for (const [method, to] of calls) {
      await api(staff, method, to).expect(403);
      await api(other.owner, method, to).expect(404);
      // The other shop's own URL with this import's id.
      if (to.includes(id)) {
        await api(other.owner, method, to.replace(s.orgId, other.orgId)).expect(404);
      }
    }
    await api(admin, 'get', path).expect(200);
    await api(admin, 'post', `${path}/${id}/apply`).expect(202);
    await work();
    expect(await products(s)).toHaveLength(1);
    expect(await products(other)).toHaveLength(0);
  });
});

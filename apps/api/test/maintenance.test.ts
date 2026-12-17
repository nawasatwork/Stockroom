// Scheduled maintenance (GET /api/cron/maintenance): who may call it, and that one run
// releases expired holds in every shop and sweeps storage.
import { checkoutResponseSchema, productSchema } from '@stockroom/shared';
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
import { StoredObjectModel } from '../src/modules/catalogue/stored-object.model.ts';
import { VariantModel } from '../src/modules/catalogue/variant.model.ts';
import {
  bearerMatches,
  cronSecretFromSetting,
} from '../src/modules/maintenance/maintenance.routes.ts';
import { CounterModel } from '../src/modules/orders/counter.model.ts';
import { OrderModel } from '../src/modules/orders/order.model.ts';
import { MembershipModel } from '../src/modules/orgs/membership.model.ts';
import { OrganisationModel } from '../src/modules/orgs/organisation.model.ts';
import { UserModel } from '../src/modules/users/user.model.ts';
import { testAppConfig } from './helpers/app-config.ts';
import { captureLogger } from './helpers/capture-logger.ts';
import { createMemoryStorage, SAMPLE_IMAGES } from './helpers/memory-storage.ts';
import { startMongoReplicaSet } from './helpers/mongo.ts';
import { codeOf, orgFixtures } from './helpers/org-fixtures.ts';

const SECRET = 'a-test-cron-secret-that-is-long-enough';
const storage = createMemoryStorage();
const logs = captureLogger();
const app = createApp({
  ...testAppConfig,
  logger: logs.logger,
  readinessChecks: [],
  storage,
  cronSecret: SECRET,
});
const { user, api, createOrg } = orgFixtures(app);

let replSet: MongoMemoryReplSet;

beforeAll(async () => {
  replSet = await startMongoReplicaSet();
  await connectMongo(replSet.getUri('stockroom_maintenance_test'), captureLogger().logger);
  for (const m of [UserModel, SessionModel, OrganisationModel, MembershipModel]) {
    await m.syncIndexes();
  }
  for (const m of [
    ProductModel,
    VariantModel,
    StockMovementModel,
    OrderModel,
    CounterModel,
    StoredObjectModel,
  ]) {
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
    for (const m of [
      ProductModel,
      VariantModel,
      StockMovementModel,
      OrderModel,
      CounterModel,
      StoredObjectModel,
    ] as const) {
      await (m as typeof OrderModel).deleteMany({});
    }
  });
  storage.objects.clear();
});

function maintenance(authorization?: string) {
  const req = request(app).get('/api/cron/maintenance');
  return authorization === undefined ? req : req.set('Authorization', authorization);
}

let shops = 0;

/** An open shop with a mug, and one checkout order holding it. */
async function shopWithCheckout(): Promise<string> {
  shops += 1;
  const owner = await user(`Owner${String(shops)}`);
  const orgId = await createOrg(owner, `Quiet Shop ${String(shops)}`);
  await api(owner, 'patch', `/orgs/${orgId}`).send({ shopOpen: true }).expect(200);
  const product = await api(owner, 'post', `/orgs/${orgId}/products`)
    .send({ name: 'Mug', status: 'active', variant: { sku: 'MUG', priceMinor: 900, onHand: 1 } })
    .expect(201);
  const variantId = productSchema.parse(product.body).variants[0]?.id ?? '';
  const slug = (await OrganisationModel.findById(orgId))?.slug ?? '';
  const placed = await api(undefined, 'post', `/shop/${slug}/checkout`)
    .send({
      customer: { name: 'Ann', email: 'ann@example.com' },
      lines: [{ variantId, quantity: 1 }],
    })
    .expect(201);
  checkoutResponseSchema.parse(placed.body);
  return orgId;
}

describe('who may run maintenance', () => {
  it('needs the scheduler secret', async () => {
    expect(codeOf(await maintenance().expect(401))).toBe('UNAUTHENTICATED');
    await maintenance(`Bearer ${SECRET}x`).expect(401);
    await maintenance(SECRET).expect(401);
    await maintenance(`Bearer ${SECRET}`).expect(200);
  });

  it('is not there at all without a secret configured', async () => {
    const off = createApp({
      ...testAppConfig,
      logger: captureLogger().logger,
      readinessChecks: [],
    });
    await request(off).get('/api/cron/maintenance').set('Authorization', 'Bearer ').expect(404);
  });

  it('compares the secret whole, whatever the lengths', () => {
    expect(bearerMatches(`Bearer ${SECRET}`, SECRET)).toBe(true);
    expect(bearerMatches(undefined, SECRET)).toBe(false);
    expect(bearerMatches('Bearer', SECRET)).toBe(false);
    expect(bearerMatches(`Bearer ${SECRET.slice(0, -1)}`, SECRET)).toBe(false);
  });

  it('logs why the schedule is off, without the secret', () => {
    const seen: string[] = [];
    const logger = {
      warn: (message: string) => seen.push(message),
      error: (details: object, message: string) =>
        seen.push(`${message} ${JSON.stringify(details)}`),
    };
    expect(cronSecretFromSetting({ status: 'on', secret: SECRET }, logger)).toBe(SECRET);
    expect(cronSecretFromSetting({ status: 'off' }, logger)).toBeNull();
    expect(
      cronSecretFromSetting(
        { status: 'misconfigured', problems: ['CRON_SECRET: Must be at least 32 characters'] },
        logger,
      ),
    ).toBeNull();
    expect(seen).toEqual([
      'CRON_SECRET not set: scheduled maintenance is off',
      'CRON_SECRET is invalid: scheduled maintenance is off until it is fixed {"problems":["CRON_SECRET: Must be at least 32 characters"]}',
    ]);
  });
});

describe('a maintenance run', () => {
  it('releases expired holds in every shop, and leaves running ones alone', async () => {
    const first = await shopWithCheckout();
    const second = await shopWithCheckout();
    const third = await shopWithCheckout();
    // The first two holds ran out; the third is still running.
    await unscoped('test: let holds run out', () =>
      OrderModel.updateMany(
        { orgId: { $in: [first, second] } },
        { $set: { holdUntil: new Date(Date.now() - 1000) } },
      ),
    );

    const res = await maintenance(`Bearer ${SECRET}`).expect(200);
    expect(res.body).toEqual({
      releasedHolds: 2,
      storageSweep: { deleted: 0, failed: 0 },
      stuckRefunds: 'off',
      overdueJobs: 0,
      // No shop is the public demo here (demo-shop.test.ts).
      demoReset: 'no-demo',
      ok: true,
    });

    for (const [orgId, status, reserved] of [
      [first, 'cancelled', 0],
      [second, 'cancelled', 0],
      [third, 'pending', 1],
    ] as const) {
      await withTenant(orgId, async () => {
        expect((await OrderModel.findOne({ orgId }))?.status).toBe(status);
        expect((await VariantModel.findOne({ orgId }))?.reserved).toBe(reserved);
      });
    }

    // A second run (Vercel may deliver one twice) finds nothing left to do.
    const again = await maintenance(`Bearer ${SECRET}`).expect(200);
    expect(again.body).toMatchObject({ releasedHolds: 0 });
  });

  it('deletes stored objects that are due, and keeps the rest', async () => {
    const orgId = await shopWithCheckout();
    const product = await withTenant(orgId, () => ProductModel.findOne({ orgId }));
    if (product === null) throw new Error('No product');
    const productId = product._id;
    const record = (key: string, deleteAfter: Date) => ({
      orgId,
      productId,
      kind: 'upload' as const,
      key,
      contentType: 'image/png' as const,
      size: SAMPLE_IMAGES.png.length,
      expiresAt: deleteAfter,
      deleteAfter,
    });
    storage.put('due', SAMPLE_IMAGES.png, 'image/png');
    storage.put('later', SAMPLE_IMAGES.png, 'image/png');
    await withTenant(orgId, () =>
      StoredObjectModel.create([
        record('due', new Date(Date.now() - 1000)),
        record('later', new Date(Date.now() + 60 * 60_000)),
      ]),
    );

    const res = await maintenance(`Bearer ${SECRET}`).expect(200);
    expect(res.body).toMatchObject({ storageSweep: { deleted: 1, failed: 0 }, ok: true });
    expect([...storage.objects.keys()]).toEqual(['later']);
  });

  it('reports what storage could not delete, to retry next time', async () => {
    const orgId = await shopWithCheckout();
    await withTenant(orgId, () =>
      StoredObjectModel.create({
        orgId,
        productId: orgId,
        kind: 'removed',
        key: 'stuck',
        contentType: 'image/png',
        size: 1,
        expiresAt: new Date(0),
        deleteAfter: new Date(0),
      }),
    );
    storage.setDown(true);
    try {
      const res = await maintenance(`Bearer ${SECRET}`).expect(200);
      expect(res.body).toMatchObject({ storageSweep: { deleted: 0, failed: 1 } });
    } finally {
      storage.setDown(false);
    }
    const left = await unscoped('test: read records', () => StoredObjectModel.countDocuments());
    expect(left).toBe(1);
  });
});

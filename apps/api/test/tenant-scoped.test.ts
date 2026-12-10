// The tenantScoped plugin itself, on a model that exists only for this test. Real
// tenant-scoped models (invites in PR 8, everything in M2) run the same suite.
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import { model, Schema, Types } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectMongo, disconnectMongo } from '../src/db/mongo.ts';
import { tenantScoped } from '../src/db/tenant-scoped.ts';
import { withTenant } from '../src/lib/tenant-context.ts';
import { captureLogger } from './helpers/capture-logger.ts';
import { startMongoReplicaSet } from './helpers/mongo.ts';
import { describeTenantScopedModel, type ScopedModel } from './helpers/tenant-scoped-suite.ts';

const widgetSchema = new Schema({ name: { type: String, required: true } });
widgetSchema.plugin(tenantScoped);
const WidgetModel = model('TenantTestWidget', widgetSchema);

let replSet: MongoMemoryReplSet;

beforeAll(async () => {
  replSet = await startMongoReplicaSet();
  await connectMongo(replSet.getUri('stockroom_tenant_test'), captureLogger().logger);
});

afterAll(async () => {
  await disconnectMongo();
  await replSet.stop();
});

describeTenantScopedModel(WidgetModel as unknown as ScopedModel, () => ({ name: 'widget' }));

describe('tenantScoped, details', () => {
  const org = new Types.ObjectId();

  it('accepts the orgId as a string or with $eq', async () => {
    await withTenant(org, async () => {
      await expect(WidgetModel.find({ orgId: org.toString() })).resolves.toEqual([]);
      await expect(WidgetModel.find({ orgId: { $eq: org } })).resolves.toEqual([]);
    });
  });

  it('keeps the tenant across awaits and inside a transaction', async () => {
    await withTenant(org, async () => {
      await WidgetModel.db.transaction(async (session) => {
        await WidgetModel.create([{ name: 'in-tx' }], { session });
        await Promise.resolve();
        expect(await WidgetModel.countDocuments({ orgId: org }).session(session)).toBe(1);
      });
    });
  });

  it('makes orgId immutable on a loaded document', async () => {
    await withTenant(org, async () => {
      const doc = await WidgetModel.create({ name: 'fixed' });
      doc.set('orgId', new Types.ObjectId());
      expect(doc.get('orgId')).toEqual(org);
    });
  });

  it('isolates concurrent requests for different tenants', async () => {
    const [a, b] = [new Types.ObjectId(), new Types.ObjectId()];
    const run = (orgId: Types.ObjectId) =>
      withTenant(orgId, async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return WidgetModel.create({ name: 'concurrent' });
      });
    const [docA, docB] = await Promise.all([run(a), run(b)]);
    expect(docA.get('orgId')).toEqual(a);
    expect(docB.get('orgId')).toEqual(b);
  });
});

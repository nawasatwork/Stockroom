// Shop currency and settings (M2 design note, ADR 0015), against a real replica set.
import { orgResponseSchema } from '@stockroom/shared';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose, { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { connectMongo, disconnectMongo } from '../src/db/mongo.ts';
import { AuditEventModel } from '../src/modules/audit/audit.model.ts';
import { SessionModel } from '../src/modules/auth/session.model.ts';
import { MembershipModel } from '../src/modules/orgs/membership.model.ts';
import { OrganisationModel } from '../src/modules/orgs/organisation.model.ts';
import { UserModel } from '../src/modules/users/user.model.ts';
import { testAppConfig } from './helpers/app-config.ts';
import { captureLogger } from './helpers/capture-logger.ts';
import { startMongoReplicaSet } from './helpers/mongo.ts';
import { codeOf, orgFixtures } from './helpers/org-fixtures.ts';

const app = createApp({ ...testAppConfig, logger: captureLogger().logger, readinessChecks: [] });
const { user, api, createOrg, addMember } = orgFixtures(app);

let replSet: MongoMemoryReplSet;

beforeAll(async () => {
  replSet = await startMongoReplicaSet();
  await connectMongo(replSet.getUri('stockroom_org_settings_test'), captureLogger().logger);
  await Promise.all(
    [UserModel, SessionModel, OrganisationModel, MembershipModel].map((m) => m.syncIndexes()),
  );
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
});

const orgOf = (body: unknown) => orgResponseSchema.parse(body).org;

describe('shop currency at creation', () => {
  it('uses the currency chosen, and USD when none is given', async () => {
    const alice = await user('Alice');
    const eur = await api(alice, 'post', '/orgs').send({ name: 'Euro Shop', currency: 'EUR' });
    expect(orgOf(eur.body)).toMatchObject({ currency: 'EUR', shopOpen: false });

    const plain = await api(alice, 'post', '/orgs').send({ name: 'Plain Shop' }).expect(201);
    expect(orgOf(plain.body).currency).toBe('USD');
  });

  it('refuses a currency that is not supported', async () => {
    const alice = await user('Alice');
    const res = await api(alice, 'post', '/orgs').send({ name: 'Shop', currency: 'XYZ' });
    expect(res.status).toBe(400);
    expect(codeOf(res)).toBe('VALIDATION_FAILED');
  });

  it('reads shops created before M2 (no currency stored) as USD and closed', async () => {
    const alice = await user('Alice');
    // Written the way M1 stored it, without the new fields (the driver skips Mongoose).
    const { insertedId } = await mongoose.connection.collection('organisations').insertOne({
      name: 'Old Shop',
      slug: 'old-shop',
      createdBy: new Types.ObjectId(alice.id),
      membershipVersion: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await addMember(insertedId.toString(), alice, 'owner');

    const res = await api(alice, 'get', `/orgs/${insertedId.toString()}`).expect(200);
    expect(orgOf(res.body)).toMatchObject({ name: 'Old Shop', currency: 'USD', shopOpen: false });
  });
});

describe('PATCH /api/orgs/:orgId', () => {
  it('lets the owner change name, currency and opening, and audits what changed', async () => {
    const alice = await user('Alice');
    const orgId = await createOrg(alice, 'Acme');

    const res = await api(alice, 'patch', `/orgs/${orgId}`)
      .send({ name: 'Acme Japan', currency: 'JPY', shopOpen: true })
      .expect(200);
    expect(res.body).toMatchObject({
      org: { name: 'Acme Japan', currency: 'JPY', shopOpen: true },
      role: 'owner',
    });

    const event = await AuditEventModel.findOne({ action: 'org.updated' }).lean();
    expect(event?.meta).toEqual({
      changes: {
        name: { from: 'Acme', to: 'Acme Japan' },
        currency: { from: 'USD', to: 'JPY' },
        shopOpen: { from: false, to: true },
      },
    });

    // Sending the same values again changes nothing and records nothing.
    await api(alice, 'patch', `/orgs/${orgId}`).send({ currency: 'JPY' }).expect(200);
    expect(await AuditEventModel.countDocuments({ action: 'org.updated' })).toBe(1);
  });

  it('is for the owner only: admins and staff get 403, outsiders 404', async () => {
    const alice = await user('Alice');
    const adam = await user('Adam');
    const sam = await user('Sam');
    const mallory = await user('Mallory');
    const orgId = await createOrg(alice);
    await addMember(orgId, adam, 'admin');
    await addMember(orgId, sam, 'staff');

    for (const member of [adam, sam]) {
      const res = await api(member, 'patch', `/orgs/${orgId}`).send({ shopOpen: true });
      expect(res.status).toBe(403);
      expect(codeOf(res)).toBe('FORBIDDEN');
    }
    const outsider = await api(mallory, 'patch', `/orgs/${orgId}`).send({ shopOpen: true });
    expect(outsider.status).toBe(404);
    await api(undefined, 'patch', `/orgs/${orgId}`).send({ shopOpen: true }).expect(401);

    const org = await OrganisationModel.findById(orgId).lean();
    expect(org?.shopOpen).toBe(false);
  });

  it('refuses an empty change and invalid values', async () => {
    const alice = await user('Alice');
    const orgId = await createOrg(alice);
    for (const body of [{}, { currency: 'usd' }, { shopOpen: 'yes' }, { name: '   ' }]) {
      const res = await api(alice, 'patch', `/orgs/${orgId}`).send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(codeOf(res)).toBe('VALIDATION_FAILED');
    }
  });
});

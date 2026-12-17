// The demo seed (src/demo/seed-demo.ts) against a real MongoDB replica set.
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { connectMongo, disconnectMongo } from '../src/db/mongo.ts';
import { SAMPLE_ORDERS, SAMPLE_PRODUCTS, SHOP_DATA } from '../src/demo/demo-shop.ts';
import { DEMO_ORG_NAME, DEMO_PEOPLE, DEMO_PENDING_INVITE, DEMO_VISITOR } from '../src/demo/demo.ts';
import { seedDemo } from '../src/demo/seed-demo.ts';
import { unscoped, withTenant } from '../src/lib/tenant-context.ts';
import { OrderModel } from '../src/modules/orders/order.model.ts';
import { ProductModel } from '../src/modules/catalogue/product.model.ts';
import { AuditEventModel } from '../src/modules/audit/audit.model.ts';
import { hashPassword, verifyPassword } from '../src/modules/auth/password.ts';
import { SessionModel } from '../src/modules/auth/session.model.ts';
import { InviteModel } from '../src/modules/orgs/invite.model.ts';
import { MembershipModel } from '../src/modules/orgs/membership.model.ts';
import { OrganisationModel } from '../src/modules/orgs/organisation.model.ts';
import {
  changeRole,
  createOrganisation,
  listMembershipsForUser,
} from '../src/modules/orgs/orgs.service.ts';
import { UserModel } from '../src/modules/users/user.model.ts';
import { captureLogger } from './helpers/capture-logger.ts';
import { startMongoReplicaSet } from './helpers/mongo.ts';

const PASSWORD = 'demo-password-for-tests';
let replSet: MongoMemoryReplSet;

beforeAll(async () => {
  replSet = await startMongoReplicaSet();
  await connectMongo(replSet.getUri('stockroom_seed_test'), captureLogger().logger);
  await Promise.all(
    [UserModel, SessionModel, OrganisationModel, MembershipModel, InviteModel].map((m) =>
      m.syncIndexes(),
    ),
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
  await unscoped('test clean-up across shops', async () => {
    await InviteModel.deleteMany({});
    for (const model of Object.values(SHOP_DATA)) await (model as typeof OrderModel).deleteMany({});
  });
});

async function demoUser(email: string) {
  const user = await UserModel.findOne({ email });
  if (user === null) throw new Error('Demo user missing');
  return user;
}

/** The history of the shop's people; products and orders have their own (demo-shop.test.ts). */
async function auditActions(orgId: string) {
  const events = await AuditEventModel.find({
    orgId: new Types.ObjectId(orgId),
    action: /^(org|member|invite)\./u,
  }).sort({ _id: 1 });
  return events.map((event) => event.action);
}

describe('seedDemo', () => {
  it('creates a shop with verified owner, admin and staff, a pending invite and history', async () => {
    const demo = await seedDemo(PASSWORD);
    const orgId = new Types.ObjectId(demo.orgId);

    for (const person of DEMO_PEOPLE) {
      const user = await demoUser(person.email);
      expect(user.emailVerifiedAt).not.toBeNull();
      expect(await verifyPassword(PASSWORD, user.passwordHash)).toBe(true);
      const memberships = await listMembershipsForUser(user._id.toString());
      expect(memberships.map(({ org, role }) => [org.name, role])).toEqual([
        [DEMO_ORG_NAME, person.role],
      ]);
    }

    const pending = await withTenant(new Types.ObjectId(demo.orgId), () =>
      InviteModel.find({ orgId: new Types.ObjectId(demo.orgId), acceptedAt: null }),
    );
    expect(pending.map((invite) => invite.email)).toEqual([DEMO_PENDING_INVITE]);

    expect(await auditActions(demo.orgId)).toEqual([
      'org.created',
      'member.invited',
      'member.joined',
      'member.invited',
      'member.joined',
      'member.invited',
      'member.joined',
      'member.invited',
      'member.invited',
      'invite.revoked',
      'org.updated',
    ]);

    // The visitor's account (ADR 0030): an admin, with a password nobody knows.
    const visitor = await demoUser(DEMO_VISITOR.email);
    expect(await verifyPassword(PASSWORD, visitor.passwordHash)).toBe(false);
    const [visiting] = await listMembershipsForUser(visitor._id.toString());
    expect([visiting?.org.name, visiting?.role]).toEqual([DEMO_ORG_NAME, 'admin']);

    // Open to customers, marked as the demo, and filled.
    const org = await OrganisationModel.findById(orgId);
    expect([org?.shopOpen, org?.demo, org?.slug]).toEqual([true, true, demo.slug]);
    await withTenant(orgId, async () => {
      expect(await ProductModel.countDocuments({ orgId })).toBe(SAMPLE_PRODUCTS.length);
      expect(await OrderModel.countDocuments({ orgId })).toBe(SAMPLE_ORDERS.length);
    });
  });

  it('resets the demo when run again, and touches nothing else', async () => {
    const first = await seedDemo(PASSWORD);
    const owner = await demoUser(DEMO_PEOPLE[0].email);
    const staff = await demoUser(DEMO_PEOPLE[2].email);

    // Someone used the demo: changed a role, signed in, created another shop...
    await changeRole(
      new Types.ObjectId(first.orgId),
      owner._id.toString(),
      staff._id.toString(),
      'admin',
    );
    await SessionModel.create({
      userId: owner._id,
      sessionKey: 'demo-visitor',
      tokenHash: 'hash',
      lastUsedAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
    });
    // ...while a real user has their own shop, which must survive.
    const stranger = await UserModel.create({
      email: 'someone@shop.example',
      name: 'Someone',
      passwordHash: await hashPassword('their-own-password'),
      emailVerifiedAt: new Date(),
    });
    const theirs = await createOrganisation(stranger._id.toString(), 'Their Shop');

    const second = await seedDemo(`${PASSWORD}-new`);

    expect(second.orgId).not.toBe(first.orgId);
    expect(await OrganisationModel.exists({ _id: new Types.ObjectId(first.orgId) })).toBeNull();
    expect(await OrganisationModel.countDocuments({ name: DEMO_ORG_NAME })).toBe(1);
    expect(
      await UserModel.countDocuments({ email: { $in: DEMO_PEOPLE.map((p) => p.email) } }),
    ).toBe(3);
    expect(await SessionModel.countDocuments({ userId: owner._id })).toBe(0);
    expect(await auditActions(first.orgId)).toEqual([]);
    expect(await AuditEventModel.countDocuments({ orgId: new Types.ObjectId(first.orgId) })).toBe(
      0,
    );
    // The old shop's products and orders went with it.
    const old = new Types.ObjectId(first.orgId);
    await withTenant(old, async () => {
      expect(await ProductModel.countDocuments({ orgId: old })).toBe(0);
      expect(await OrderModel.countDocuments({ orgId: old })).toBe(0);
    });

    const [staffMembership] = await listMembershipsForUser(staff._id.toString());
    expect(staffMembership?.role).toBe('staff');
    expect(
      await verifyPassword(`${PASSWORD}-new`, (await demoUser(DEMO_PEOPLE[0].email)).passwordHash),
    ).toBe(true);

    expect(await listMembershipsForUser(stranger._id.toString())).toEqual([theirs]);
  });
});

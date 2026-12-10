// Organisations, roles and tenant isolation over HTTP, against a real MongoDB replica set
// (transactions included). Members are added directly in the database here; invites,
// the real way in, come in PR 8.
import { problemDetailsSchema, type Role } from '@stockroom/shared';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose, { Types } from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { connectMongo, disconnectMongo } from '../src/db/mongo.ts';
import { AuditEventModel } from '../src/modules/audit/audit.model.ts';
import { hashPassword } from '../src/modules/auth/password.ts';
import { SessionModel } from '../src/modules/auth/session.model.ts';
import { MembershipModel } from '../src/modules/orgs/membership.model.ts';
import { OrganisationModel } from '../src/modules/orgs/organisation.model.ts';
import { changeRole } from '../src/modules/orgs/orgs.service.ts';
import { UserModel } from '../src/modules/users/user.model.ts';
import { testAppConfig } from './helpers/app-config.ts';
import { captureLogger } from './helpers/capture-logger.ts';
import { cookieHeader, cookieValue } from './helpers/cookies.ts';
import { startMongoReplicaSet } from './helpers/mongo.ts';

const app = createApp({ ...testAppConfig, logger: captureLogger().logger, readinessChecks: [] });
const PASSWORD = 'a long enough password';
let passwordHash: string;

interface TestUser {
  id: string;
  email: string;
  cookie: string;
}

/** A user in the database, signed in through the API. */
async function user(name: string, { verified = true } = {}): Promise<TestUser> {
  const email = `${name.toLowerCase()}@shop.example`;
  const created = await UserModel.create({
    email,
    name,
    passwordHash,
    emailVerifiedAt: verified ? new Date() : null,
  });
  const login = await request(app)
    .post('/api/auth/login')
    .set('Sec-Fetch-Site', 'same-origin')
    .send({ email, password: PASSWORD })
    .expect(200);
  return {
    id: created._id.toString(),
    email,
    cookie: cookieHeader({ '__Host-access': cookieValue(login, '__Host-access') }),
  };
}

/** A request as `as`, from the dashboard (same-origin). */
function api(as: TestUser | undefined, method: 'get' | 'post' | 'patch' | 'delete', path: string) {
  const req = request(app)[method](`/api${path}`).set('Sec-Fetch-Site', 'same-origin');
  return as === undefined ? req : req.set('Cookie', as.cookie);
}

async function createOrg(owner: TestUser, name = 'Acme Supplies'): Promise<string> {
  const res = await api(owner, 'post', '/orgs').send({ name }).expect(201);
  return (res.body as { org: { id: string } }).org.id;
}

async function addMember(orgId: string, member: TestUser, role: Role): Promise<void> {
  await MembershipModel.create({ orgId, userId: member.id, role });
}

async function roleOf(orgId: string, member: TestUser): Promise<string | undefined> {
  const m = await MembershipModel.findOne({ orgId, userId: member.id }).lean();
  return m?.role;
}

function codeOf(res: request.Response): string {
  return problemDetailsSchema.parse(res.body).code;
}

let replSet: MongoMemoryReplSet;

beforeAll(async () => {
  replSet = await startMongoReplicaSet();
  await connectMongo(replSet.getUri('stockroom_orgs_test'), captureLogger().logger);
  await Promise.all(
    [UserModel, SessionModel, OrganisationModel, MembershipModel, AuditEventModel].map((m) =>
      m.syncIndexes(),
    ),
  );
  passwordHash = await hashPassword(PASSWORD);
});

afterAll(async () => {
  await disconnectMongo();
  await replSet.stop();
});

beforeEach(async () => {
  await Promise.all([
    UserModel.deleteMany({}),
    SessionModel.deleteMany({}),
    OrganisationModel.deleteMany({}),
    MembershipModel.deleteMany({}),
    AuditEventModel.deleteMany({}),
  ]);
});

describe('POST /api/orgs', () => {
  it('creates the org with the caller as owner, and /me lists it', async () => {
    const alice = await user('Alice');
    const res = await api(alice, 'post', '/orgs').send({ name: '  Acme Supplies! ' });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      org: { name: 'Acme Supplies!', slug: 'acme-supplies' },
      role: 'owner',
    });
    const me = await api(alice, 'get', '/me').expect(200);
    expect((me.body as { memberships: unknown }).memberships).toEqual([res.body]);

    const event = await AuditEventModel.findOne({ action: 'org.created' }).lean();
    expect(event?.orgId?.toString()).toBe((res.body as { org: { id: string } }).org.id);
  });

  it('gives a second org with the same name its own slug', async () => {
    const alice = await user('Alice');
    await createOrg(alice, 'Acme');
    const second = await api(alice, 'post', '/orgs').send({ name: 'Acme' }).expect(201);
    expect((second.body as { org: { slug: string } }).org.slug).toMatch(/^acme-[0-9a-f]{6}$/);
  });

  it('requires a verified email', async () => {
    const unverified = await user('Una', { verified: false });
    const res = await api(unverified, 'post', '/orgs').send({ name: 'Una Co' });
    expect(res.status).toBe(403);
    expect(codeOf(res)).toBe('EMAIL_NOT_VERIFIED');
    expect(await OrganisationModel.countDocuments()).toBe(0);
  });

  it('requires a name and a signed-in user', async () => {
    const alice = await user('Alice');
    expect(codeOf(await api(alice, 'post', '/orgs').send({ name: '  ' }))).toBe(
      'VALIDATION_FAILED',
    );
    expect((await api(undefined, 'post', '/orgs').send({ name: 'x' })).status).toBe(401);
  });
});

describe('reading an org', () => {
  it('shows members the org, their role and the member list', async () => {
    const alice = await user('Alice');
    const sam = await user('Sam');
    const orgId = await createOrg(alice);
    await addMember(orgId, sam, 'staff');

    const org = await api(sam, 'get', `/orgs/${orgId}`).expect(200);
    expect(org.body).toMatchObject({ org: { id: orgId }, role: 'staff' });
    const members = await api(sam, 'get', `/orgs/${orgId}/members`).expect(200);
    expect((members.body as { members: unknown[] }).members).toEqual([
      expect.objectContaining({ email: alice.email, role: 'owner' }),
      expect.objectContaining({ email: sam.email, role: 'staff' }),
    ]);
  });

  it.each([
    ['an org they are not in', 'other'],
    ['an org that does not exist', new Types.ObjectId().toString()],
    ['a malformed id', 'not-an-id'],
  ])('answers the same 404 for %s', async (_case, target) => {
    const alice = await user('Alice');
    const bob = await user('Bob');
    const orgId = target === 'other' ? await createOrg(alice) : target;
    const res = await api(bob, 'get', `/orgs/${orgId}`);
    expect(res.status).toBe(404);
    expect(problemDetailsSchema.parse(res.body)).toMatchObject({
      code: 'NOT_FOUND',
      detail: 'No such organisation.',
    });
  });
});

describe('PATCH /api/orgs/:orgId/members/:userId (change role)', () => {
  it('lets an owner change a role, and records it', async () => {
    const alice = await user('Alice');
    const sam = await user('Sam');
    const orgId = await createOrg(alice);
    await addMember(orgId, sam, 'staff');

    const res = await api(alice, 'patch', `/orgs/${orgId}/members/${sam.id}`).send({
      role: 'admin',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ userId: sam.id, role: 'admin' });
    const event = await AuditEventModel.findOne({ action: 'member.role_changed' }).lean();
    expect(event).toMatchObject({ targetId: sam.id, meta: { from: 'staff', to: 'admin' } });
  });

  it.each(['admin', 'staff'] as const)('refuses an %s with 403 FORBIDDEN', async (role) => {
    const alice = await user('Alice');
    const actor = await user('Actor');
    const sam = await user('Sam');
    const orgId = await createOrg(alice);
    await addMember(orgId, actor, role);
    await addMember(orgId, sam, 'staff');

    const res = await api(actor, 'patch', `/orgs/${orgId}/members/${sam.id}`).send({
      role: 'admin',
    });
    expect(res.status).toBe(403);
    expect(codeOf(res)).toBe('FORBIDDEN');
    expect(await roleOf(orgId, sam)).toBe('staff');
  });

  it('never demotes the last owner', async () => {
    const alice = await user('Alice');
    const orgId = await createOrg(alice);
    const res = await api(alice, 'patch', `/orgs/${orgId}/members/${alice.id}`).send({
      role: 'admin',
    });
    expect(res.status).toBe(409);
    expect(codeOf(res)).toBe('LAST_OWNER');
    expect(await roleOf(orgId, alice)).toBe('owner');
  });

  it('transfers ownership: make someone owner, then step down', async () => {
    const alice = await user('Alice');
    const bob = await user('Bob');
    const orgId = await createOrg(alice);
    await addMember(orgId, bob, 'admin');
    await api(alice, 'patch', `/orgs/${orgId}/members/${bob.id}`)
      .send({ role: 'owner' })
      .expect(200);
    await api(alice, 'patch', `/orgs/${orgId}/members/${alice.id}`)
      .send({ role: 'admin' })
      .expect(200);
    expect([await roleOf(orgId, alice), await roleOf(orgId, bob)]).toEqual(['admin', 'owner']);
  });

  it('keeps an owner when two owners demote each other at the same moment', async () => {
    // Deterministic version of the race (firing two HTTP requests at once rarely makes
    // their transactions overlap, so that test passed even with the protection removed).
    // Alice's transaction demotes Bob and is held open; meanwhile Bob demotes Alice.
    const alice = await user('Alice');
    const bob = await user('Bob');
    const orgId = new Types.ObjectId(await createOrg(alice));
    await addMember(orgId.toString(), bob, 'owner');

    const aliceTx = await mongoose.startSession();
    aliceTx.startTransaction();
    // What changeRole does first: bump the org's version, then change the role.
    await OrganisationModel.updateOne(
      { _id: orgId },
      { $inc: { membershipVersion: 1 } },
      { session: aliceTx },
    );
    await MembershipModel.updateOne(
      { orgId, userId: bob.id },
      { role: 'admin' },
      { session: aliceTx },
    );

    // Bob's demotion of Alice runs while Alice's transaction is still open. Its snapshot
    // shows two owners, so without the version bump it would commit too: zero owners.
    const bobsAttempt = changeRole(orgId, bob.id, alice.id, 'admin').then(
      () => 'committed',
      (error: unknown) => (error as { code?: string }).code,
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    await aliceTx.commitTransaction();
    await aliceTx.endSession();

    // Bob's transaction hit a write conflict on the org document, was retried after
    // Alice's commit, and then saw that he is no longer an owner.
    expect(await bobsAttempt).toBe('FORBIDDEN');
    expect(await roleOf(orgId.toString(), alice)).toBe('owner');
    expect(await MembershipModel.countDocuments({ orgId, role: 'owner' })).toBe(1);
  });

  it('answers 404 for someone who is not a member', async () => {
    const alice = await user('Alice');
    const orgId = await createOrg(alice);
    const res = await api(
      alice,
      'patch',
      `/orgs/${orgId}/members/${new Types.ObjectId().toString()}`,
    ).send({
      role: 'staff',
    });
    expect(res.status).toBe(404);
  });
});

describe('DELETE /api/orgs/:orgId/members/:userId (remove or leave)', () => {
  async function team() {
    const owner = await user('Olive');
    const admin = await user('Adam');
    const staff = await user('Stan');
    const staff2 = await user('Sara');
    const orgId = await createOrg(owner);
    await addMember(orgId, admin, 'admin');
    await addMember(orgId, staff, 'staff');
    await addMember(orgId, staff2, 'staff');
    return { orgId, owner, admin, staff, staff2 };
  }

  it('lets an admin remove staff, and the removed user loses access', async () => {
    const { orgId, admin, staff } = await team();
    await api(admin, 'delete', `/orgs/${orgId}/members/${staff.id}`).expect(204);
    expect(await roleOf(orgId, staff)).toBeUndefined();
    expect((await api(staff, 'get', `/orgs/${orgId}`)).status).toBe(404);
    expect(await AuditEventModel.countDocuments({ action: 'member.removed' })).toBe(1);
  });

  it('lets an owner remove an admin', async () => {
    const { orgId, owner, admin } = await team();
    await api(owner, 'delete', `/orgs/${orgId}/members/${admin.id}`).expect(204);
  });

  it.each([
    ['an admin removing an owner', 'admin', 'owner'],
    ['staff removing other staff', 'staff', 'staff2'],
    ['staff removing an admin', 'staff', 'admin'],
  ] as const)('refuses %s', async (_case, actorKey, targetKey) => {
    const people = await team();
    const res = await api(
      people[actorKey],
      'delete',
      `/orgs/${people.orgId}/members/${people[targetKey].id}`,
    );
    expect(res.status).toBe(403);
    expect(await roleOf(people.orgId, people[targetKey])).toBeDefined();
  });

  it('lets anyone leave, except the last owner', async () => {
    const { orgId, owner, staff } = await team();
    await api(staff, 'delete', `/orgs/${orgId}/members/${staff.id}`).expect(204);
    expect(await AuditEventModel.countDocuments({ action: 'member.left' })).toBe(1);

    const res = await api(owner, 'delete', `/orgs/${orgId}/members/${owner.id}`);
    expect(res.status).toBe(409);
    expect(codeOf(res)).toBe('LAST_OWNER');
  });
});

describe('GET /api/orgs/:orgId/audit', () => {
  it('shows owners and admins the org events, newest first, a page at a time', async () => {
    const alice = await user('Alice');
    const sam = await user('Sam');
    const orgId = await createOrg(alice);
    await addMember(orgId, sam, 'staff');
    await api(alice, 'patch', `/orgs/${orgId}/members/${sam.id}`)
      .send({ role: 'admin' })
      .expect(200);
    await api(alice, 'patch', `/orgs/${orgId}/members/${sam.id}`)
      .send({ role: 'staff' })
      .expect(200);

    const first = await api(alice, 'get', `/orgs/${orgId}/audit?limit=2`).expect(200);
    const page1 = first.body as {
      events: { action: string; actor: { name: string } }[];
      nextCursor: string;
    };
    expect(page1.events.map((e) => e.action)).toEqual([
      'member.role_changed',
      'member.role_changed',
    ]);
    expect(page1.events[0]?.actor.name).toBe('Alice');

    const second = await api(
      alice,
      'get',
      `/orgs/${orgId}/audit?limit=2&before=${page1.nextCursor}`,
    ).expect(200);
    expect(second.body).toMatchObject({ events: [{ action: 'org.created' }], nextCursor: null });
  });

  it('does not show account events or other orgs', async () => {
    const alice = await user('Alice'); // her sign-in is an account event, orgId null
    const orgA = await createOrg(alice, 'A');
    await createOrg(alice, 'B');
    const res = await api(alice, 'get', `/orgs/${orgA}/audit`).expect(200);
    expect((res.body as { events: { action: string; targetId: string }[] }).events).toEqual([
      expect.objectContaining({ action: 'org.created', targetId: orgA }),
    ]);
  });

  it('is closed to staff', async () => {
    const alice = await user('Alice');
    const sam = await user('Sam');
    const orgId = await createOrg(alice);
    await addMember(orgId, sam, 'staff');
    expect(codeOf(await api(sam, 'get', `/orgs/${orgId}/audit`))).toBe('FORBIDDEN');
  });

  it('rejects a malformed cursor', async () => {
    const alice = await user('Alice');
    const orgId = await createOrg(alice);
    expect(codeOf(await api(alice, 'get', `/orgs/${orgId}/audit?before=zzz`))).toBe(
      'VALIDATION_FAILED',
    );
  });
});

describe('tenant isolation: a member of org B against org A (ADR 0012)', () => {
  it('gets 404 on every org A endpoint, and changes nothing', async () => {
    const alice = await user('Alice');
    const sam = await user('Sam');
    const bob = await user('Bob');
    const orgA = await createOrg(alice, 'Org A');
    await addMember(orgA, sam, 'staff');
    await createOrg(bob, 'Org B'); // Bob is an owner, just not of A
    const before = await MembershipModel.find({ orgId: orgA }).sort({ userId: 1 }).lean();
    const auditBefore = await AuditEventModel.countDocuments({ orgId: orgA });

    const attempts = [
      api(bob, 'get', `/orgs/${orgA}`),
      api(bob, 'get', `/orgs/${orgA}/members`),
      api(bob, 'get', `/orgs/${orgA}/audit`),
      api(bob, 'patch', `/orgs/${orgA}/members/${sam.id}`).send({ role: 'owner' }),
      api(bob, 'patch', `/orgs/${orgA}/members/${bob.id}`).send({ role: 'owner' }),
      api(bob, 'delete', `/orgs/${orgA}/members/${sam.id}`),
      api(bob, 'delete', `/orgs/${orgA}/members/${alice.id}`),
    ];
    for (const res of await Promise.all(attempts)) {
      expect(res.status).toBe(404);
      expect(codeOf(res)).toBe('NOT_FOUND');
    }

    expect(await MembershipModel.find({ orgId: orgA }).sort({ userId: 1 }).lean()).toEqual(before);
    expect(await AuditEventModel.countDocuments({ orgId: orgA })).toBe(auditBefore);
  });
});

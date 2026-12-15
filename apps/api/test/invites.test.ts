// Invites: create, list, revoke, accept, and tenant isolation, against a real MongoDB
// replica set, with a memory mailer.
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { connectMongo, disconnectMongo } from '../src/db/mongo.ts';
import { settleBackgroundTasks } from '../src/lib/background.ts';
import { generateToken, hashToken } from '../src/lib/secure-token.ts';
import { unscoped } from '../src/lib/tenant-context.ts';
import { AuditEventModel } from '../src/modules/audit/audit.model.ts';
import { EmailTokenModel } from '../src/modules/auth/email-token.model.ts';
import { SessionModel } from '../src/modules/auth/session.model.ts';
import { InviteModel } from '../src/modules/orgs/invite.model.ts';
import { MembershipModel } from '../src/modules/orgs/membership.model.ts';
import { OrganisationModel } from '../src/modules/orgs/organisation.model.ts';
import { UserModel } from '../src/modules/users/user.model.ts';
import { TEST_APP_ORIGIN, testAppConfig } from './helpers/app-config.ts';
import { captureLogger } from './helpers/capture-logger.ts';
import { inlineJobs } from './helpers/inline-jobs.ts';
import { createMemoryMailer, tokenFrom } from './helpers/memory-mailer.ts';
import { startMongoReplicaSet } from './helpers/mongo.ts';
import { codeOf, orgFixtures, PASSWORD, type TestUser } from './helpers/org-fixtures.ts';
import { describeTenantScopedModel, type ScopedModel } from './helpers/tenant-scoped-suite.ts';

const mailer = createMemoryMailer();
const log = captureLogger();
const app = createApp({
  ...testAppConfig,
  jobQueue: inlineJobs({ mailer }),
  logger: log.logger,
  readinessChecks: [],
});
const { user, signIn, api, createOrg, addMember, roleOf } = orgFixtures(app);

/** Sends an invite and returns the token from the email it produced. */
async function invite(as: TestUser, orgId: string, email: string, role = 'staff') {
  const res = await api(as, 'post', `/orgs/${orgId}/invites`).send({ email, role });
  await settleBackgroundTasks();
  return {
    res,
    token: res.status === 201 ? tokenFrom(mailer.to(email.trim().toLowerCase()).at(-1)) : '',
  };
}

const accept = (as: TestUser, token: string) => api(as, 'post', '/invites/accept').send({ token });

let replSet: MongoMemoryReplSet;

beforeAll(async () => {
  replSet = await startMongoReplicaSet();
  await connectMongo(replSet.getUri('stockroom_invites_test'), captureLogger().logger);
  await Promise.all([
    UserModel.syncIndexes(),
    SessionModel.syncIndexes(),
    OrganisationModel.syncIndexes(),
    MembershipModel.syncIndexes(),
    InviteModel.syncIndexes(),
    EmailTokenModel.syncIndexes(),
  ]);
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
    EmailTokenModel.deleteMany({}),
    unscoped('test cleanup', () => InviteModel.deleteMany({})),
  ]);
  mailer.clear();
  log.lines.length = 0;
});

// The checks ADR 0012 requires of every tenant-scoped model.
describeTenantScopedModel(InviteModel as unknown as ScopedModel, () => ({
  email: 'someone@shop.example',
  role: 'staff',
  tokenHash: hashToken(generateToken()),
  invitedBy: new Types.ObjectId(),
  expiresAt: new Date(Date.now() + 60_000),
}));

describe('POST /api/orgs/:orgId/invites', () => {
  it('emails a link with the token in the fragment, and stores only its hash', async () => {
    const alice = await user('Alice');
    const orgId = await createOrg(alice, '<b>Evil</b> Shop');
    const { res, token } = await invite(alice, orgId, 'New.Person@Shop.Example', 'admin');

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      email: 'new.person@shop.example',
      role: 'admin',
      invitedBy: { id: alice.id, name: 'Alice' },
    });
    const [mail] = mailer.to('new.person@shop.example');
    expect(mail?.text).toContain(`${TEST_APP_ORIGIN}/accept-invite#token=${token}`);
    // Org names are user input: escaped in HTML, never in the subject.
    expect(mail?.subject).toBe("You're invited to an organisation on Stockroom");
    expect(mail?.html).toContain('&lt;b&gt;Evil&lt;/b&gt; Shop');
    expect(mail?.html).not.toContain('<b>Evil</b>');

    const stored = await unscoped('test', () => InviteModel.find({}).lean());
    expect(stored[0]?.tokenHash).toBe(hashToken(token));
    expect(JSON.stringify(stored)).not.toContain(token);
    const event = await AuditEventModel.findOne({ action: 'member.invited' }).lean();
    expect(event).toMatchObject({ meta: { email: 'new.person@shop.example', role: 'admin' } });
  });

  it('lets admins invite staff, but not admins; staff not at all', async () => {
    const alice = await user('Alice');
    const adam = await user('Adam');
    const stan = await user('Stan');
    const orgId = await createOrg(alice);
    await addMember(orgId, adam, 'admin');
    await addMember(orgId, stan, 'staff');

    expect((await invite(adam, orgId, 'a@shop.example', 'staff')).res.status).toBe(201);
    expect(codeOf((await invite(adam, orgId, 'b@shop.example', 'admin')).res)).toBe('FORBIDDEN');
    expect(codeOf((await invite(stan, orgId, 'c@shop.example', 'staff')).res)).toBe('FORBIDDEN');
  });

  it('never invites as owner', async () => {
    const alice = await user('Alice');
    const orgId = await createOrg(alice);
    const { res } = await invite(alice, orgId, 'x@shop.example', 'owner');
    expect(codeOf(res)).toBe('VALIDATION_FAILED');
  });

  it('refuses to invite an existing member', async () => {
    const alice = await user('Alice');
    const sam = await user('Sam');
    const orgId = await createOrg(alice);
    await addMember(orgId, sam, 'staff');
    expect(codeOf((await invite(alice, orgId, sam.email)).res)).toBe('ALREADY_MEMBER');
  });

  it('replaces an earlier invite to the same address: only the newest link works', async () => {
    const alice = await user('Alice');
    const orgId = await createOrg(alice);
    const first = await invite(alice, orgId, 'sam@shop.example');
    const second = await invite(alice, orgId, 'sam@shop.example');
    const sam = await user('Sam');

    expect(codeOf(await accept(sam, first.token))).toBe('TOKEN_INVALID');
    await accept(sam, second.token).expect(200);
  });
});

describe('listing and revoking invites', () => {
  it('lists pending invites for owners and admins, not staff', async () => {
    const alice = await user('Alice');
    const stan = await user('Stan');
    const orgId = await createOrg(alice);
    await addMember(orgId, stan, 'staff');
    await invite(alice, orgId, 'one@shop.example');
    await invite(alice, orgId, 'two@shop.example');

    const list = await api(alice, 'get', `/orgs/${orgId}/invites`).expect(200);
    expect((list.body as { invites: { email: string }[] }).invites.map((i) => i.email)).toEqual([
      'two@shop.example',
      'one@shop.example',
    ]);
    expect(codeOf(await api(stan, 'get', `/orgs/${orgId}/invites`))).toBe('FORBIDDEN');
  });

  it('leaves expired and accepted invites out', async () => {
    const alice = await user('Alice');
    const orgId = await createOrg(alice);
    const { token } = await invite(alice, orgId, 'sam@shop.example');
    await invite(alice, orgId, 'old@shop.example');
    await unscoped('test: expire one invite', () =>
      InviteModel.updateOne({ email: 'old@shop.example' }, { expiresAt: new Date(Date.now() - 1) }),
    );
    await accept(await user('Sam'), token).expect(200);

    const list = await api(alice, 'get', `/orgs/${orgId}/invites`).expect(200);
    expect(list.body).toEqual({ invites: [] });
  });

  it('revokes: the link stops working', async () => {
    const alice = await user('Alice');
    const orgId = await createOrg(alice);
    const { res, token } = await invite(alice, orgId, 'sam@shop.example');
    const inviteId = (res.body as { id: string }).id;

    await api(alice, 'delete', `/orgs/${orgId}/invites/${inviteId}`).expect(204);
    expect(codeOf(await accept(await user('Sam'), token))).toBe('TOKEN_INVALID');
    expect(await AuditEventModel.countDocuments({ action: 'invite.revoked' })).toBe(1);
    await api(alice, 'delete', `/orgs/${orgId}/invites/${inviteId}`).expect(404);
  });

  it("doesn't let an admin revoke an admin invite", async () => {
    const alice = await user('Alice');
    const adam = await user('Adam');
    const orgId = await createOrg(alice);
    await addMember(orgId, adam, 'admin');
    const { res } = await invite(alice, orgId, 'boss@shop.example', 'admin');
    const inviteId = (res.body as { id: string }).id;
    expect(codeOf(await api(adam, 'delete', `/orgs/${orgId}/invites/${inviteId}`))).toBe(
      'FORBIDDEN',
    );
  });
});

describe('POST /api/invites/accept', () => {
  it('joins the org with the invited role', async () => {
    const alice = await user('Alice');
    const orgId = await createOrg(alice);
    const { token } = await invite(alice, orgId, 'sam@shop.example', 'admin');
    const sam = await user('Sam');

    const res = await accept(sam, token);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ org: { id: orgId }, role: 'admin' });
    expect(await roleOf(orgId, sam)).toBe('admin');
    expect(await AuditEventModel.countDocuments({ action: 'member.joined', orgId })).toBe(1);

    // The one cross-tenant lookup is deliberate and visible in the logs.
    expect(log.lines.some((l) => l.msg === 'Unscoped tenant access')).toBe(true);
    // Used once, never again.
    expect(codeOf(await accept(sam, token))).toBe('TOKEN_INVALID');
  });

  it('only lets the invited address accept, without saying which address it was', async () => {
    const alice = await user('Alice');
    const orgId = await createOrg(alice);
    const { token } = await invite(alice, orgId, 'sam@shop.example');
    const mallory = await user('Mallory');

    const res = await accept(mallory, token);
    expect(codeOf(res)).toBe('FORBIDDEN');
    expect(JSON.stringify(res.body)).not.toContain('sam@shop.example');
    expect(await roleOf(orgId, mallory)).toBeUndefined();
    // The invite is still good for Sam.
    await accept(await user('Sam'), token).expect(200);
  });

  it('requires a verified email', async () => {
    const alice = await user('Alice');
    const orgId = await createOrg(alice);
    const { token } = await invite(alice, orgId, 'sam@shop.example');
    const sam = await user('Sam', { verified: false });
    expect(codeOf(await accept(sam, token))).toBe('EMAIL_NOT_VERIFIED');
  });

  it('rejects unknown and expired links', async () => {
    const alice = await user('Alice');
    const orgId = await createOrg(alice);
    const { token } = await invite(alice, orgId, 'sam@shop.example');
    const sam = await user('Sam');
    expect(codeOf(await accept(sam, generateToken()))).toBe('TOKEN_INVALID');

    await unscoped('test: expire', () =>
      InviteModel.updateMany({}, { expiresAt: new Date(Date.now() - 1) }),
    );
    expect(codeOf(await accept(sam, token))).toBe('TOKEN_INVALID');
  });

  it('answers ALREADY_MEMBER for a member, and requires sign-in', async () => {
    const alice = await user('Alice');
    const sam = await user('Sam');
    const orgId = await createOrg(alice);
    const { token } = await invite(alice, orgId, sam.email);
    await addMember(orgId, sam, 'staff'); // joined some other way meanwhile
    expect(codeOf(await accept(sam, token))).toBe('ALREADY_MEMBER');
    expect((await accept({ ...sam, cookie: '' }, token)).status).toBe(401);
  });

  it('works for someone with no account yet: sign up, verify, accept', async () => {
    const alice = await user('Alice');
    const orgId = await createOrg(alice);
    const { token } = await invite(alice, orgId, 'newbie@shop.example');

    await api(undefined, 'post', '/auth/register')
      .send({ email: 'newbie@shop.example', password: PASSWORD, name: 'Newbie' })
      .expect(202);
    await settleBackgroundTasks();
    const verifyToken = tokenFrom(
      mailer.to('newbie@shop.example').find((m) => m.subject.startsWith('Verify')),
    );
    await api(undefined, 'post', '/auth/verify-email').send({ token: verifyToken }).expect(204);

    const newbie: TestUser = {
      id: '',
      email: 'newbie@shop.example',
      cookie: await signIn('newbie@shop.example'),
    };
    await accept(newbie, token).expect(200);
    const me = await api(newbie, 'get', '/me').expect(200);
    expect(me.body).toMatchObject({ memberships: [{ org: { id: orgId }, role: 'staff' }] });
  });
});

describe('tenant isolation for invites (ADR 0012)', () => {
  it("gives a member of org B 404 on org A's invites, and changes nothing", async () => {
    const alice = await user('Alice');
    const bob = await user('Bob');
    const orgA = await createOrg(alice, 'Org A');
    await createOrg(bob, 'Org B');
    const { res } = await invite(alice, orgA, 'sam@shop.example');
    const inviteId = (res.body as { id: string }).id;

    for (const attempt of [
      api(bob, 'get', `/orgs/${orgA}/invites`),
      api(bob, 'post', `/orgs/${orgA}/invites`).send({ email: 'x@shop.example', role: 'staff' }),
      api(bob, 'delete', `/orgs/${orgA}/invites/${inviteId}`),
    ]) {
      expect(codeOf(await attempt)).toBe('NOT_FOUND');
    }
    const invites = await unscoped('test', () => InviteModel.find({}).lean());
    expect(invites.map((i) => i.email)).toEqual(['sam@shop.example']);
  });

  it("can't revoke org A's invite through org B's URL", async () => {
    const alice = await user('Alice');
    const bob = await user('Bob');
    const orgA = await createOrg(alice, 'Org A');
    const orgB = await createOrg(bob, 'Org B');
    const { res } = await invite(alice, orgA, 'sam@shop.example');
    const inviteId = (res.body as { id: string }).id;

    // Bob is owner of B, and asks B to delete A's invite by its id: not found in B.
    await api(bob, 'delete', `/orgs/${orgB}/invites/${inviteId}`).expect(404);
    expect(await unscoped('test', () => InviteModel.countDocuments({}))).toBe(1);
  });
});

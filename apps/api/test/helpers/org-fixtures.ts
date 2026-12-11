// Users, organisations and memberships for HTTP tests about orgs and invites.
import { problemDetailsSchema, type Role } from '@stockroom/shared';
import type { Express } from 'express';
import request from 'supertest';
import { hashPassword } from '../../src/modules/auth/password.ts';
import { MembershipModel } from '../../src/modules/orgs/membership.model.ts';
import { UserModel } from '../../src/modules/users/user.model.ts';
import { cookieHeader, cookieValue } from './cookies.ts';

export const PASSWORD = 'a long enough password';

export interface TestUser {
  id: string;
  email: string;
  cookie: string;
}

export type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

export function orgFixtures(app: Express) {
  // Hashing is deliberately slow (ADR 0011); every fixture user shares one hash.
  let passwordHash: Promise<string> | undefined;

  /** A user in the database, signed in through the API. */
  async function user(name: string, { verified = true } = {}): Promise<TestUser> {
    passwordHash ??= hashPassword(PASSWORD);
    const email = `${name.toLowerCase()}@shop.example`;
    const created = await UserModel.create({
      email,
      name,
      passwordHash: await passwordHash,
      emailVerifiedAt: verified ? new Date() : null,
    });
    return { id: created._id.toString(), email, cookie: await signIn(email) };
  }

  /** Signs in through the API; returns the access cookie to send back. */
  async function signIn(email: string, password = PASSWORD): Promise<string> {
    const login = await request(app)
      .post('/api/auth/login')
      .set('Sec-Fetch-Site', 'same-origin')
      .send({ email, password })
      .expect(200);
    return cookieHeader({ '__Host-access': cookieValue(login, '__Host-access') });
  }

  /** A request as `as` (or signed out), from the dashboard (same-origin). */
  function api(as: TestUser | undefined, method: Method, path: string) {
    const req = request(app)[method](`/api${path}`).set('Sec-Fetch-Site', 'same-origin');
    return as === undefined ? req : req.set('Cookie', as.cookie);
  }

  async function createOrg(owner: TestUser, name = 'Acme Supplies'): Promise<string> {
    const res = await api(owner, 'post', '/orgs').send({ name }).expect(201);
    return (res.body as { org: { id: string } }).org.id;
  }

  /** Adds a membership directly in the database (no invite). */
  async function addMember(orgId: string, member: TestUser, role: Role): Promise<void> {
    await MembershipModel.create({ orgId, userId: member.id, role });
  }

  async function roleOf(orgId: string, member: TestUser): Promise<string | undefined> {
    const m = await MembershipModel.findOne({ orgId, userId: member.id }).lean();
    return m?.role;
  }

  return { user, signIn, api, createOrg, addMember, roleOf };
}

export function codeOf(res: request.Response): string {
  return problemDetailsSchema.parse(res.body).code;
}

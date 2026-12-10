// Sign-up, sign-in, sign-out and /me against a real MongoDB replica set.
import { problemDetailsSchema, userSchema } from '@stockroom/shared';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { connectMongo, disconnectMongo } from '../src/db/mongo.ts';
import { SessionModel } from '../src/modules/auth/session.model.ts';
import { UserModel } from '../src/modules/users/user.model.ts';
import { testAppConfig } from './helpers/app-config.ts';
import { captureLogger } from './helpers/capture-logger.ts';
import { startMongoReplicaSet } from './helpers/mongo.ts';

const app = createApp({ ...testAppConfig, logger: captureLogger().logger, readinessChecks: [] });

const alice = { email: 'alice@shop.example', password: 'a long enough password', name: 'Alice' };

/** Browsers send this on requests from our own dashboard (ADR 0010). */
const post = (path: string) => request(app).post(path).set('Sec-Fetch-Site', 'same-origin');

let replSet: MongoMemoryReplSet;

beforeAll(async () => {
  replSet = await startMongoReplicaSet();
  await connectMongo(replSet.getUri('stockroom_auth_test'), captureLogger().logger);
  // Build the unique indexes now, so tests don't race their background creation.
  await Promise.all([UserModel.syncIndexes(), SessionModel.syncIndexes()]);
});

afterAll(async () => {
  await disconnectMongo();
  await replSet.stop();
});

beforeEach(async () => {
  await Promise.all([UserModel.deleteMany({}), SessionModel.deleteMany({})]);
});

/** Set-Cookie headers by cookie name. */
function setCookies(res: request.Response): Record<string, string> {
  const raw = res.headers['set-cookie'] as unknown;
  const list = Array.isArray(raw) ? (raw as string[]) : [];
  return Object.fromEntries(list.map((c) => [c.slice(0, c.indexOf('=')), c]));
}

/** The "name=value" part of each Set-Cookie, ready to send back as a Cookie header. */
function cookieHeader(res: request.Response): string {
  return Object.values(setCookies(res))
    .map((c) => c.split(';')[0] ?? '')
    .join('; ');
}

async function signUpAndIn(): Promise<request.Response> {
  await post('/api/auth/register').send(alice).expect(202);
  return post('/api/auth/login').send({ email: alice.email, password: alice.password }).expect(200);
}

describe('POST /api/auth/register', () => {
  it('creates the account and answers 202 check-email', async () => {
    const res = await post('/api/auth/register').send(alice);
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ status: 'check-email' });
    const user = await UserModel.findOne({ email: alice.email }).lean();
    expect(user?.passwordHash).toMatch(/^\$argon2id\$/);
    expect(user?.emailVerifiedAt).toBeNull();
  });

  it('gives the same answer for a taken email and creates nothing (no enumeration)', async () => {
    await post('/api/auth/register').send(alice).expect(202);
    const again = await post('/api/auth/register').send({ ...alice, name: 'Mallory' });
    expect(again.status).toBe(202);
    expect(again.body).toEqual({ status: 'check-email' });
    expect(await UserModel.countDocuments()).toBe(1);
    expect((await UserModel.findOne().lean())?.name).toBe('Alice');
  });

  it('treats emails case-insensitively', async () => {
    await post('/api/auth/register')
      .send({ ...alice, email: '  Alice@Shop.Example ' })
      .expect(202);
    expect((await UserModel.findOne().lean())?.email).toBe('alice@shop.example');
  });

  it('rejects a short password with field-level errors', async () => {
    const res = await post('/api/auth/register').send({ ...alice, password: 'short' });
    expect(res.status).toBe(400);
    expect(problemDetailsSchema.parse(res.body).errors).toEqual([
      { path: 'password', message: 'Use at least 12 characters' },
    ]);
  });
});

describe('POST /api/auth/login', () => {
  it('sets both cookies with the attributes from ADR 0009', async () => {
    const res = await signUpAndIn();
    const cookies = setCookies(res);

    const access = cookies['__Host-access'] ?? '';
    expect(access).toMatch(/; Max-Age=600;/);
    expect(access).toMatch(/; Path=\/;/);
    expect(access).toMatch(/; HttpOnly; Secure; SameSite=Lax$/);
    expect(access).not.toMatch(/Domain=/i);

    const refresh = cookies['__Secure-refresh'] ?? '';
    expect(refresh).toMatch(/; Max-Age=2592000;/);
    expect(refresh).toMatch(/; Path=\/api\/auth;/);
    expect(refresh).toMatch(/; HttpOnly; Secure; SameSite=Lax$/);
  });

  it('returns the user without any secret fields', async () => {
    const res = await signUpAndIn();
    const { user } = res.body as { user: unknown };
    expect(userSchema.strict().parse(user)).toMatchObject({
      email: alice.email,
      name: 'Alice',
      emailVerified: false,
    });
    expect(JSON.stringify(res.body)).not.toMatch(/argon2|passwordHash/);
  });

  it('stores only a hash of the refresh token, plus device details', async () => {
    const res = await signUpAndIn();
    const token = (setCookies(res)['__Secure-refresh'] ?? '').split(';')[0]?.split('=')[1] ?? '';
    const session = await SessionModel.findOne().lean();
    expect(session?.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(session)).not.toContain(token);
    expect(session).toMatchObject({ revokedAt: null, ip: expect.any(String) as string });
  });

  it('opens a new session on every sign-in', async () => {
    await signUpAndIn();
    await post('/api/auth/login')
      .send({ email: alice.email, password: alice.password })
      .expect(200);
    expect(await SessionModel.countDocuments()).toBe(2);
  });

  it.each([
    ['wrong password', { email: alice.email, password: 'not the password!' }],
    ['unknown email', { email: 'bob@shop.example', password: alice.password }],
  ])('answers %s with one identical 401', async (_case, body) => {
    await post('/api/auth/register').send(alice).expect(202);
    const res = await post('/api/auth/login').send(body);
    expect(res.status).toBe(401);
    expect(problemDetailsSchema.parse(res.body)).toMatchObject({
      code: 'INVALID_CREDENTIALS',
      title: 'Invalid email or password',
    });
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('accepts the email in any case', async () => {
    await post('/api/auth/register').send(alice).expect(202);
    await post('/api/auth/login')
      .send({ email: 'ALICE@shop.example', password: alice.password })
      .expect(200);
  });
});

describe('GET /api/me', () => {
  it('returns the signed-in user', async () => {
    const login = await signUpAndIn();
    const res = await request(app).get('/api/me').set('Cookie', cookieHeader(login));
    expect(res.status).toBe(200);
    expect(userSchema.parse((res.body as { user: unknown }).user).email).toBe(alice.email);
  });

  it.each([
    ['no cookie', undefined],
    ['a garbage token', '__Host-access=not.a.jwt'],
    ['the refresh token in place of the access token', 'from-login'],
  ])('answers 401 UNAUTHENTICATED with %s', async (_case, cookie) => {
    let header = cookie;
    if (cookie === 'from-login') {
      const login = await signUpAndIn();
      const refresh = (setCookies(login)['__Secure-refresh'] ?? '').split(';')[0] ?? '';
      header = refresh.replace('__Secure-refresh', '__Host-access');
    }
    const req = request(app).get('/api/me');
    const res = await (header === undefined ? req : req.set('Cookie', header));
    expect(res.status).toBe(401);
    expect(problemDetailsSchema.parse(res.body).code).toBe('UNAUTHENTICATED');
  });
});

describe('POST /api/auth/logout', () => {
  it('revokes the session and clears both cookies', async () => {
    const login = await signUpAndIn();
    const res = await post('/api/auth/logout').set('Cookie', cookieHeader(login));
    expect(res.status).toBe(204);

    const session = await SessionModel.findOne().lean();
    expect(session).toMatchObject({ revokedReason: 'logout' });
    expect(session?.revokedAt).toBeInstanceOf(Date);

    const cleared = setCookies(res);
    expect(cleared['__Host-access']).toMatch(/Expires=Thu, 01 Jan 1970/);
    expect(cleared['__Secure-refresh']).toMatch(/Path=\/api\/auth;.*Expires=Thu, 01 Jan 1970/);
  });

  it('succeeds without any cookie (already signed out)', async () => {
    await post('/api/auth/logout').expect(204);
  });

  it('is protected against CSRF like every state change', async () => {
    const login = await signUpAndIn();
    const res = await request(app)
      .post('/api/auth/logout')
      .set('Cookie', cookieHeader(login))
      .set('Sec-Fetch-Site', 'cross-site');
    expect(res.status).toBe(403);
  });
});

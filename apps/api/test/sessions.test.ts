// Refresh rotation, reuse detection, the two-tab race, and session management (ADR 0009),
// against a real MongoDB replica set.
import {
  problemDetailsSchema,
  revokeOtherSessionsResponseSchema,
  sessionsResponseSchema,
} from '@stockroom/shared';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { connectMongo, disconnectMongo } from '../src/db/mongo.ts';
import { ACCESS_COOKIE, REFRESH_COOKIE } from '../src/modules/auth/cookies.ts';
import { SESSION_IDLE_MS, SessionModel } from '../src/modules/auth/session.model.ts';
import { REFRESH_GRACE_MS } from '../src/modules/auth/sessions.service.ts';
import { UserModel } from '../src/modules/users/user.model.ts';
import { testAppConfig } from './helpers/app-config.ts';
import { captureLogger } from './helpers/capture-logger.ts';
import { cookieHeader, cookieValue, setCookies } from './helpers/cookies.ts';
import { startMongoReplicaSet } from './helpers/mongo.ts';

const { logger, lines } = captureLogger();
const app = createApp({ ...testAppConfig, logger, readinessChecks: [] });

const PASSWORD = 'a long enough password';
const send = (method: 'post' | 'delete', path: string) =>
  request(app)[method](path).set('Sec-Fetch-Site', 'same-origin');

/** One signed-in device: its current cookies, updated as it refreshes. */
interface Device {
  access: string | undefined;
  refresh: string | undefined;
}

let replSet: MongoMemoryReplSet;

beforeAll(async () => {
  replSet = await startMongoReplicaSet();
  await connectMongo(replSet.getUri('stockroom_sessions_test'), captureLogger().logger);
  await Promise.all([UserModel.syncIndexes(), SessionModel.syncIndexes()]);
});

afterAll(async () => {
  await disconnectMongo();
  await replSet.stop();
});

beforeEach(async () => {
  await Promise.all([UserModel.deleteMany({}), SessionModel.deleteMany({})]);
  lines.length = 0;
});

async function signUp(email = 'alice@shop.example'): Promise<string> {
  await send('post', '/api/auth/register')
    .send({ email, password: PASSWORD, name: 'A' })
    .expect(202);
  return email;
}

async function signIn(email = 'alice@shop.example'): Promise<Device> {
  const res = await send('post', '/api/auth/login').send({ email, password: PASSWORD }).expect(200);
  return { access: cookieValue(res, ACCESS_COOKIE), refresh: cookieValue(res, REFRESH_COOKIE) };
}

function refreshWith(refreshToken: string | undefined) {
  return send('post', '/api/auth/refresh').set(
    'Cookie',
    cookieHeader({ [REFRESH_COOKIE]: refreshToken }),
  );
}

/** Refreshes like the browser would: on success the device keeps the new cookies. */
async function refresh(device: Device): Promise<request.Response> {
  const res = await refreshWith(device.refresh);
  if (res.status === 204) {
    device.access = cookieValue(res, ACCESS_COOKIE);
    device.refresh = cookieValue(res, REFRESH_COOKIE);
  }
  return res;
}

const asDevice = (device: Device) => cookieHeader({ [ACCESS_COOKIE]: device.access });
const codeOf = (res: request.Response) => problemDetailsSchema.parse(res.body).code;

async function onlySession() {
  const sessions = await SessionModel.find().lean();
  expect(sessions).toHaveLength(1);
  const [session] = sessions;
  if (session === undefined) throw new Error('unreachable');
  return session;
}

/** Pretend the last rotation happened `ms` ago (instead of waiting in the test). */
async function ageRotation(ms: number) {
  await SessionModel.updateMany({}, { $set: { rotatedAt: new Date(Date.now() - ms) } });
}

describe('POST /api/auth/refresh', () => {
  it('rotates the refresh token and issues a new access token', async () => {
    await signUp();
    const device = await signIn();
    const before = { ...device };

    const res = await refresh(device);
    expect(res.status).toBe(204);
    expect(device.refresh).not.toBe(before.refresh);
    // A new access cookie is set. (Signed within the same second for the same session, it
    // can be byte-identical to the old one: JWT timestamps are whole seconds.)
    expect(device.access).toBeDefined();
    // Same session (same key before the dot), new secret.
    expect(device.refresh?.split('.')[0]).toBe(before.refresh?.split('.')[0]);

    const session = await onlySession();
    expect(session.previousTokenHash).not.toBeNull();
    expect(session.rotatedAt).toBeInstanceOf(Date);
    await request(app).get('/api/me').set('Cookie', asDevice(device)).expect(200);
  });

  it('keeps the refresh cookie scoped and bounded by the 30-day session', async () => {
    await signUp();
    const device = await signIn();
    const res = await refresh(device);
    const cookie = setCookies(res)[REFRESH_COOKIE] ?? '';
    expect(cookie).toMatch(/; Path=\/api\/auth;/);
    const maxAge = Number(/Max-Age=(\d+)/.exec(cookie)?.[1]);
    expect(maxAge).toBeLessThanOrEqual(30 * 24 * 60 * 60);
    expect(maxAge).toBeGreaterThan(30 * 24 * 60 * 60 - 60);
  });

  it('answers a just-replaced token with REFRESH_SUPERSEDED and keeps the session', async () => {
    await signUp();
    const device = await signIn();
    const oldToken = device.refresh;
    await refresh(device);

    const late = await refreshWith(oldToken);
    expect(late.status).toBe(401);
    expect(codeOf(late)).toBe('REFRESH_SUPERSEDED');
    // Cookies untouched: clearing them would sign the winning tab out too.
    expect(late.headers['set-cookie']).toBeUndefined();

    expect((await onlySession()).revokedAt).toBeNull();
    expect((await refresh(device)).status).toBe(204);
  });

  it('lets exactly one of two simultaneous refreshes win (the two-tab race)', async () => {
    await signUp();
    const device = await signIn();
    const [a, b] = await Promise.all([refreshWith(device.refresh), refreshWith(device.refresh)]);
    expect([a.status, b.status].sort()).toEqual([204, 401]);
    const loser = a.status === 401 ? a : b;
    expect(codeOf(loser)).toBe('REFRESH_SUPERSEDED');
    expect((await onlySession()).revokedAt).toBeNull();
  });

  it('revokes the whole session when a replaced token is replayed after the grace window', async () => {
    await signUp();
    const device = await signIn();
    const stolen = device.refresh;
    await refresh(device);
    await ageRotation(REFRESH_GRACE_MS + 1000);

    const replay = await refreshWith(stolen);
    expect(replay.status).toBe(401);
    expect(codeOf(replay)).toBe('UNAUTHENTICATED');
    expect(setCookies(replay)[REFRESH_COOKIE]).toMatch(/Expires=Thu, 01 Jan 1970/);

    expect(await onlySession()).toMatchObject({ revokedReason: 'refresh-token-reuse' });
    // The legitimate device is signed out too: nobody can tell which holder is honest.
    expect((await refresh(device)).status).toBe(401);
    expect(lines.some((l) => l.msg === 'Refresh token reuse detected; session revoked')).toBe(true);
  });

  it('detects a replay of a token several rotations old', async () => {
    await signUp();
    const device = await signIn();
    const stolen = device.refresh;
    for (let i = 0; i < 3; i++) await refresh(device);

    expect((await refreshWith(stolen)).status).toBe(401);
    expect(await onlySession()).toMatchObject({ revokedReason: 'refresh-token-reuse' });
  });

  it.each([
    ['no cookie', undefined],
    ['a malformed token', 'not-a-token'],
    ['an unknown session key', 'AAAAAAAAAAAAAAAAAAAAAA.secret'],
  ])('rejects %s without touching any session', async (_case, token) => {
    await signUp();
    await signIn();
    const res = await refreshWith(token);
    expect(res.status).toBe(401);
    expect(codeOf(res)).toBe('UNAUTHENTICATED');
    expect((await onlySession()).revokedAt).toBeNull();
  });

  it('refuses a session that has been idle for 7 days', async () => {
    await signUp();
    const device = await signIn();
    await SessionModel.updateMany(
      {},
      { $set: { lastUsedAt: new Date(Date.now() - SESSION_IDLE_MS - 1000) } },
    );
    expect((await refresh(device)).status).toBe(401);
  });

  it('refuses a session past its 30-day maximum', async () => {
    await signUp();
    const device = await signIn();
    await SessionModel.updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await refresh(device)).status).toBe(401);
  });

  it('refuses a signed-out session', async () => {
    await signUp();
    const device = await signIn();
    await send('post', '/api/auth/logout')
      .set('Cookie', cookieHeader({ [REFRESH_COOKIE]: device.refresh }))
      .expect(204);
    expect((await refresh(device)).status).toBe(401);
  });
});

describe('POST /api/auth/logout', () => {
  it('needs the secret, not just the session key', async () => {
    await signUp();
    const device = await signIn();
    const key = device.refresh?.split('.')[0] ?? '';
    await send('post', '/api/auth/logout')
      .set('Cookie', cookieHeader({ [REFRESH_COOKIE]: `${key}.guessed-secret` }))
      .expect(204);
    expect((await onlySession()).revokedAt).toBeNull();
  });
});

describe('session management', () => {
  async function threeDevices() {
    await signUp();
    return [await signIn(), await signIn(), await signIn()] as const;
  }

  it('lists active sessions and marks the current one', async () => {
    const [laptop] = await threeDevices();
    const res = await request(app).get('/api/me/sessions').set('Cookie', asDevice(laptop));
    expect(res.status).toBe(200);
    const { sessions } = sessionsResponseSchema.parse(res.body);
    expect(sessions).toHaveLength(3);
    expect(sessions.filter((s) => s.current)).toHaveLength(1);
    expect(JSON.stringify(res.body)).not.toMatch(/tokenHash|sessionKey/);
  });

  it('signs out every other device and keeps this one', async () => {
    const [laptop, phone, tablet] = await threeDevices();
    const res = await send('post', '/api/me/sessions/revoke-others').set(
      'Cookie',
      asDevice(laptop),
    );
    expect(revokeOtherSessionsResponseSchema.parse(res.body)).toEqual({ revoked: 2 });

    expect((await refresh(phone)).status).toBe(401);
    expect((await refresh(tablet)).status).toBe(401);
    expect((await refresh(laptop)).status).toBe(204);
  });

  it('signs out one chosen device', async () => {
    const [laptop, phone] = await threeDevices();
    const list = sessionsResponseSchema.parse(
      (await request(app).get('/api/me/sessions').set('Cookie', asDevice(phone))).body,
    );
    const phoneId = list.sessions.find((s) => s.current)?.id ?? '';
    await send('delete', `/api/me/sessions/${phoneId}`).set('Cookie', asDevice(laptop)).expect(204);
    expect((await refresh(phone)).status).toBe(401);
    expect((await refresh(laptop)).status).toBe(204);
  });

  it('answers 404 for another user’s session', async () => {
    await signUp('alice@shop.example');
    await signUp('bob@shop.example');
    const alice = await signIn('alice@shop.example');
    const bob = await signIn('bob@shop.example');
    const bobsList = sessionsResponseSchema.parse(
      (await request(app).get('/api/me/sessions').set('Cookie', asDevice(bob))).body,
    );
    const bobsId = bobsList.sessions[0]?.id ?? '';
    const res = await send('delete', `/api/me/sessions/${bobsId}`).set('Cookie', asDevice(alice));
    expect(res.status).toBe(404);
    expect((await refresh(bob)).status).toBe(204);
  });

  it('refuses session management from a signed-out device with a still-valid access token', async () => {
    const [laptop, phone] = await threeDevices();
    await send('post', '/api/me/sessions/revoke-others')
      .set('Cookie', asDevice(laptop))
      .expect(200);
    // The phone's 10-minute access token has not expired, but its session is gone.
    const res = await send('post', '/api/me/sessions/revoke-others').set('Cookie', asDevice(phone));
    expect(res.status).toBe(401);
    expect((await refresh(laptop)).status).toBe(204);
  });
});

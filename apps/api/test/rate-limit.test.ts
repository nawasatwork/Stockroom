// Rate limits, login lockout, fail-closed behaviour and the audit trail (ADR 0013).
import { problemDetailsSchema } from '@stockroom/shared';
import { Redis } from 'ioredis';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { settleBackgroundTasks } from '../src/lib/background.ts';
import { connectMongo, disconnectMongo } from '../src/db/mongo.ts';
import { AuditEventModel } from '../src/modules/audit/audit.model.ts';
import { REFRESH_COOKIE } from '../src/modules/auth/cookies.ts';
import { SessionModel } from '../src/modules/auth/session.model.ts';
import { REFRESH_GRACE_MS } from '../src/modules/auth/sessions.service.ts';
import {
  createLoginGuard,
  LOCKOUT_FAILURES,
  SLOWDOWN_DELAY_MS,
  SLOWDOWN_FAILURES,
} from '../src/modules/rate-limit/login-guard.ts';
import { createRedisRateLimitStore } from '../src/modules/rate-limit/store.ts';
import { UserModel } from '../src/modules/users/user.model.ts';
import { testAppConfig } from './helpers/app-config.ts';
import { captureLogger } from './helpers/capture-logger.ts';
import { cookieHeader, cookieValue } from './helpers/cookies.ts';
import { createMemoryRateLimitStore } from './helpers/memory-rate-limit-store.ts';
import { startMongoReplicaSet } from './helpers/mongo.ts';

const store = createMemoryRateLimitStore();
// trustProxy "vercel": tests pick the client IP with X-Forwarded-For, like Vercel sets it.
const app = createApp({
  ...testAppConfig,
  trustProxy: 'vercel',
  rateLimitStore: store,
  logger: captureLogger().logger,
  readinessChecks: [],
});

const EMAIL = 'alice@shop.example';
const PASSWORD = 'a long enough password';
const HOME = '203.0.113.7';
const CAFE = '198.51.100.20';

const post = (path: string, ip = HOME) =>
  request(app).post(path).set('Sec-Fetch-Site', 'same-origin').set('X-Forwarded-For', ip);
const login = (password: string, ip = HOME, email = EMAIL) =>
  post('/api/auth/login', ip).send({ email, password });
const codeOf = (res: request.Response) => problemDetailsSchema.parse(res.body).code;

let replSet: MongoMemoryReplSet;

beforeAll(async () => {
  replSet = await startMongoReplicaSet();
  await connectMongo(replSet.getUri('stockroom_ratelimit_test'), captureLogger().logger);
  await Promise.all([
    UserModel.syncIndexes(),
    SessionModel.syncIndexes(),
    AuditEventModel.syncIndexes(),
  ]);
});

afterAll(async () => {
  await disconnectMongo();
  await replSet.stop();
});

beforeEach(async () => {
  // Work a previous test left running after its response must not land in this one.
  await settleBackgroundTasks();
  store.clear();
  await Promise.all([
    UserModel.deleteMany({}),
    SessionModel.deleteMany({}),
    AuditEventModel.deleteMany({}),
  ]);
  await post('/api/auth/register', '192.0.2.1')
    .send({ email: EMAIL, password: PASSWORD, name: 'Alice' })
    .expect(202);
  // Sign-up writes its audit event after the response (ADR 0014): wait for it, or it
  // could land after the clean-up below.
  await settleBackgroundTasks();
  // Start each test from a clean slate: no counters, no events from the setup sign-up.
  store.clear();
  await AuditEventModel.deleteMany({});
});

describe('per-IP limits', () => {
  it('allows 20 sign-in attempts per 10 minutes from one IP, then answers 429', async () => {
    for (let i = 0; i < 20; i++) await login(PASSWORD, HOME, `nobody${String(i)}@x.example`);
    const res = await login(PASSWORD);
    expect(res.status).toBe(429);
    expect(codeOf(res)).toBe('RATE_LIMITED');
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    // Another IP is unaffected.
    expect((await login(PASSWORD, CAFE)).status).toBe(200);
  });

  it('allows 5 sign-ups per hour from one IP', async () => {
    for (let i = 0; i < 5; i++) {
      await post('/api/auth/register')
        .send({ email: `u${String(i)}@shop.example`, password: PASSWORD, name: 'U' })
        .expect(202);
    }
    const res = await post('/api/auth/register').send({
      email: 'u6@shop.example',
      password: PASSWORD,
      name: 'U',
    });
    expect(res.status).toBe(429);
  });

  it('counts a whole IPv6 /64 as one client', async () => {
    for (let i = 0; i < 20; i++) {
      await login('wrong password!', `2001:db8:1:2::${String(i + 1)}`, `n${String(i)}@x.example`);
    }
    expect((await login(PASSWORD, '2001:db8:1:2:ffff::1')).status).toBe(429);
  });
});

describe('login lockout (per email + IP)', () => {
  it(`locks the email from that IP after ${String(LOCKOUT_FAILURES)} failures, even for the right password`, async () => {
    for (let i = 0; i < LOCKOUT_FAILURES; i++) {
      expect((await login('wrong password!')).status).toBe(401);
    }
    const locked = await login(PASSWORD);
    expect(locked.status).toBe(429);
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(14 * 60);
  });

  it('does not lock the real user out from another IP', async () => {
    for (let i = 0; i < LOCKOUT_FAILURES; i++) await login('wrong password!', CAFE);
    expect((await login(PASSWORD, CAFE)).status).toBe(429);
    expect((await login(PASSWORD, HOME)).status).toBe(200);
  });

  it('forgets earlier failures after a successful sign-in', async () => {
    for (let i = 0; i < LOCKOUT_FAILURES - 1; i++) await login('wrong password!');
    await login(PASSWORD).expect(200);
    for (let i = 0; i < LOCKOUT_FAILURES - 1; i++) await login('wrong password!');
    expect((await login(PASSWORD)).status).toBe(200);
  });

  it('locks unknown emails the same way (no hint that the account does not exist)', async () => {
    for (let i = 0; i < LOCKOUT_FAILURES; i++) await login('x', HOME, 'ghost@shop.example');
    expect((await login('x', HOME, 'ghost@shop.example')).status).toBe(429);
  });
});

describe('slowdown across IPs', () => {
  it(`delays every attempt for an email after ${String(SLOWDOWN_FAILURES)} failures in an hour`, async () => {
    const sleep = vi.fn(() => Promise.resolve());
    const guard = createLoginGuard(createMemoryRateLimitStore(), sleep);
    for (let i = 0; i < SLOWDOWN_FAILURES; i++) {
      await guard.recordFailure(EMAIL, `10.0.${String(Math.floor(i / 4))}.${String(i % 4)}`);
    }
    // A fresh IP is not locked out, only slowed down.
    expect(await guard.check(EMAIL, '10.9.9.9')).toEqual({ allowed: true });
    expect(sleep).toHaveBeenCalledWith(SLOWDOWN_DELAY_MS);
  });
});

describe('when the rate-limit store is down', () => {
  it('refuses sign-in with 503 instead of allowing unlimited guessing (fail closed)', async () => {
    const broken = createLoginGuardFailingApp();
    const res = await request(broken)
      .post('/api/auth/login')
      .set('Sec-Fetch-Site', 'same-origin')
      .send({ email: EMAIL, password: PASSWORD });
    expect(res.status).toBe(503);
    expect(codeOf(res)).toBe('SERVICE_UNAVAILABLE');
  });

  function createLoginGuardFailingApp() {
    const down = () => Promise.reject(new Error('ECONNREFUSED'));
    return createApp({
      ...testAppConfig,
      rateLimitStore: { hit: down, peek: down, reset: down },
      logger: captureLogger().logger,
      readinessChecks: [],
    });
  }
});

describe('audit trail', () => {
  const actions = async () =>
    (await AuditEventModel.find().sort({ at: 1 }).lean()).map((e) => e.action);

  it('records sign-up', async () => {
    await post('/api/auth/register', '192.0.2.9')
      .send({ email: 'carol@shop.example', password: PASSWORD, name: 'Carol' })
      .expect(202);
    // Sign-up records its audit event after the response (ADR 0014), so wait for it.
    await settleBackgroundTasks();
    const event = await AuditEventModel.findOne({ action: 'user.registered' }).lean();
    expect(event).toMatchObject({ ip: '192.0.2.9' });
    expect(event?.actorUserId).not.toBeNull();
  });

  it('records failed sign-ins without storing the email, then the lockout', async () => {
    for (let i = 0; i < LOCKOUT_FAILURES; i++) await login('wrong password!');
    expect(await actions()).toEqual([
      ...Array<string>(LOCKOUT_FAILURES).fill('login.failed'),
      'login.locked_out',
    ]);
    const event = await AuditEventModel.findOne({ action: 'login.failed' }).lean();
    expect(event).toMatchObject({ ip: HOME, meta: { emailHash: expect.any(String) as string } });
    expect(JSON.stringify(event)).not.toContain(EMAIL);
    expect(event?.requestId).not.toBe('');
  });

  it('records sign-in and sign-out with the session they concern', async () => {
    const res = await login(PASSWORD).expect(200);
    await post('/api/auth/logout')
      .set('Cookie', cookieHeader({ [REFRESH_COOKIE]: cookieValue(res, REFRESH_COOKIE) }))
      .expect(204);
    const events = await AuditEventModel.find().sort({ at: 1 }).lean();
    expect(events.map((e) => e.action)).toEqual(['login.succeeded', 'logout']);
    expect(events[0]?.targetId).toBe(events[1]?.targetId);
    expect(events[0]?.targetType).toBe('session');
  });

  it('records refresh-token reuse', async () => {
    const res = await login(PASSWORD).expect(200);
    const stolen = cookieValue(res, REFRESH_COOKIE);
    await post('/api/auth/refresh')
      .set('Cookie', cookieHeader({ [REFRESH_COOKIE]: stolen }))
      .expect(204);
    await SessionModel.updateMany(
      {},
      { $set: { rotatedAt: new Date(Date.now() - REFRESH_GRACE_MS - 1000) } },
    );
    await post('/api/auth/refresh')
      .set('Cookie', cookieHeader({ [REFRESH_COOKIE]: stolen }))
      .expect(401);
    expect(await actions()).toContain('session.reuse_detected');
  });
});

describe.runIf(process.env.TEST_REDIS_URL)('Redis store (live)', () => {
  let redis: Redis;
  const key = `test:${String(Date.now())}`;

  beforeAll(async () => {
    redis = new Redis(process.env.TEST_REDIS_URL ?? '', { lazyConnect: true });
    await redis.connect();
  });

  afterAll(async () => {
    await redis.del(`rl:${key}`);
    await redis.quit();
  });

  it('counts hits atomically, even when they arrive at the same moment', async () => {
    const redisStore = createRedisRateLimitStore(redis);
    const counts = await Promise.all(Array.from({ length: 50 }, () => redisStore.hit(key, 60_000)));
    expect(counts.map((c) => c.count).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 50 }, (_, i) => i + 1),
    );
    const ttl = await redis.pttl(`rl:${key}`);
    expect(ttl).toBeGreaterThan(55_000);
    expect(ttl).toBeLessThanOrEqual(60_000);
  });

  it('peeks without counting, and resets', async () => {
    const redisStore = createRedisRateLimitStore(redis);
    const before = await redisStore.peek(key);
    expect((await redisStore.peek(key)).count).toBe(before.count);
    await redisStore.reset(key);
    expect(await redisStore.peek(key)).toEqual({ count: 0, resetInMs: 0 });
  });
});

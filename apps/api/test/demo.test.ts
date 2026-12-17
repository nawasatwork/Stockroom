// The public demo (ADR 0030): a visitor gets in with one click, sees Demo Shop with its
// customers masked, can't change anything or see other visitors, and can still buy from
// the shop. Against a real MongoDB replica set, with the demo built by the real seed.
import {
  meResponseSchema,
  ordersResponseSchema,
  orderSchema,
  problemDetailsSchema,
  shopProductsResponseSchema,
} from '@stockroom/shared';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { connectMongo, disconnectMongo } from '../src/db/mongo.ts';
import { seedDemo } from '../src/demo/seed-demo.ts';
import { AuditAction, AuditEventModel } from '../src/modules/audit/audit.model.ts';
import { ACCESS_COOKIE, REFRESH_COOKIE } from '../src/modules/auth/cookies.ts';
import { DEMO_SESSION_MS, SessionModel } from '../src/modules/auth/session.model.ts';
import { UserModel } from '../src/modules/users/user.model.ts';
import { DEMO_VISITOR } from '../src/demo/demo.ts';
import { testAppConfig } from './helpers/app-config.ts';
import { captureLogger } from './helpers/capture-logger.ts';
import { cookieHeader, cookieValue } from './helpers/cookies.ts';
import { createMemoryRateLimitStore } from './helpers/memory-rate-limit-store.ts';
import { startMongoReplicaSet } from './helpers/mongo.ts';

const log = captureLogger();
const app = createApp({ ...testAppConfig, logger: log.logger, readinessChecks: [] });

const send = (method: 'get' | 'post' | 'delete', path: string, cookie?: string) => {
  const req = request(app)[method](path).set('Sec-Fetch-Site', 'same-origin');
  return cookie === undefined ? req : req.set('Cookie', cookie);
};

interface Visitor {
  access: string | undefined;
  refresh: string | undefined;
  cookie: string;
}

async function lookAround(): Promise<Visitor> {
  const res = await send('post', '/api/auth/demo').expect(200);
  const access = cookieValue(res, ACCESS_COOKIE);
  const refresh = cookieValue(res, REFRESH_COOKIE);
  return {
    access,
    refresh,
    cookie: cookieHeader({ [ACCESS_COOKIE]: access, [REFRESH_COOKIE]: refresh }),
  };
}

let replSet: MongoMemoryReplSet;
let demo: Awaited<ReturnType<typeof seedDemo>>;
let visitor: Visitor;
const orgPath = () => `/api/orgs/${demo.orgId}`;

beforeAll(async () => {
  replSet = await startMongoReplicaSet();
  await connectMongo(replSet.getUri('stockroom_demo_test'), log.logger);
  await Promise.all([UserModel.syncIndexes(), SessionModel.syncIndexes()]);
  // Before the seed: there is no demo yet.
  const none = await send('post', '/api/auth/demo');
  expect(none.status).toBe(404);
  demo = await seedDemo('demo-password-for-tests');
  visitor = await lookAround();
});

afterAll(async () => {
  await disconnectMongo();
  await replSet.stop();
});

describe('looking around the demo', () => {
  it('signs a visitor in as an admin of Demo Shop, marked as a demo', async () => {
    const res = await send('get', '/api/me', visitor.cookie).expect(200);
    const me = meResponseSchema.parse(res.body);
    expect(me.demo).toBe(true);
    expect(me.user.email).toBe(DEMO_VISITOR.email);
    expect(me.memberships.map(({ org, role }) => [org.id, role])).toEqual([[demo.orgId, 'admin']]);
  });

  it('keeps nothing about the visitor, for an hour at most', async () => {
    const before = Date.now();
    const res = await send('post', '/api/auth/demo').set('User-Agent', 'Their Browser').expect(200);
    const session = await SessionModel.findOne({ demo: true }).sort({ _id: -1 });
    expect(session).toMatchObject({ ip: '', userAgent: '', demo: true });
    const lasts = (session?.expiresAt.getTime() ?? 0) - before;
    expect(lasts).toBeGreaterThan(DEMO_SESSION_MS - 5_000);
    expect(lasts).toBeLessThanOrEqual(DEMO_SESSION_MS + 1_000);
    expect(meResponseSchema.parse(res.body).demo).toBe(true);
  });

  it('writes nothing to the audit log, coming or going', async () => {
    const visitorId = (await UserModel.findOne({ email: DEMO_VISITOR.email }))?._id ?? null;
    const someone = await lookAround();
    await send('post', '/api/auth/logout', someone.cookie).expect(204);
    // The seed's "joined the shop" is about the shop's people; sign-ins would be about visitors.
    const signIns = await AuditEventModel.countDocuments({
      actorUserId: visitorId,
      action: { $in: [AuditAction.LOGIN_SUCCEEDED, AuditAction.LOGOUT] },
    });
    expect(signIns).toBe(0);
  });

  it('stays a demo after a refresh', async () => {
    const someone = await lookAround();
    const res = await send('post', '/api/auth/refresh', someone.cookie).expect(204);
    const fresh = cookieHeader({ [ACCESS_COOKIE]: cookieValue(res, ACCESS_COOKIE) });
    const me = await send('get', '/api/me', fresh).expect(200);
    expect(meResponseSchema.parse(me.body).demo).toBe(true);
    const write = await send('post', `${orgPath()}/orders`, fresh).send({});
    expect(problemDetailsSchema.parse(write.body).code).toBe('DEMO_READ_ONLY');
  });

  it('refuses a change with DEMO_READ_ONLY, and explains', async () => {
    const res = await send('post', `${orgPath()}/products`, visitor.cookie)
      .send({ name: 'Free stuff', variant: { sku: 'FREE', priceMinor: 0 } })
      .expect(403);
    const problem = problemDetailsSchema.parse(res.body);
    expect(problem.code).toBe('DEMO_READ_ONLY');
    expect(problem.detail).toMatch(/look at everything, but not change it/);
  });

  it('has no Devices page: it would list the other visitors', async () => {
    const res = await send('get', '/api/me/sessions', visitor.cookie).expect(403);
    expect(problemDetailsSchema.parse(res.body).code).toBe('DEMO_READ_ONLY');
  });

  it('gets no live stream, only the 30-second refresh', async () => {
    await send('get', `${orgPath()}/stream`, visitor.cookie).expect(204);
  });

  it('shows customers as initials, without email', async () => {
    const res = await send('get', `${orgPath()}/orders?limit=50`, visitor.cookie).expect(200);
    const { orders } = ordersResponseSchema.parse(res.body);
    expect(orders.length).toBe(demo.orders);
    for (const { customer } of orders) {
      expect(customer.name).toMatch(/^(\p{Lu}\.)( \p{Lu}\.)*$/u);
      expect(customer.email).toBeNull();
    }
    const first = orders[0];
    const one = await send('get', `${orgPath()}/orders/${first?.id ?? ''}`, visitor.cookie);
    expect(orderSchema.parse(one.body).customer).toEqual(first?.customer);
  });

  it('finds orders by number, but not by a customer’s email', async () => {
    const all = ordersResponseSchema.parse(
      (await send('get', `${orgPath()}/orders`, visitor.cookie).expect(200)).body,
    );
    const number = all.orders[0]?.number ?? 0;
    const byNumber = await send('get', `${orgPath()}/orders?q=${String(number)}`, visitor.cookie);
    expect(ordersResponseSchema.parse(byNumber.body).orders.map((o) => o.number)).toEqual([number]);
    const byEmail = await send('get', `${orgPath()}/orders?q=someone%40`, visitor.cookie);
    expect(ordersResponseSchema.parse(byEmail.body).orders).toEqual([]);
  });

  it('can still buy from the demo shop, and the order arrives masked', async () => {
    const shop = await send('get', `/api/shop/${demo.slug}/products`, visitor.cookie).expect(200);
    const mug = shopProductsResponseSchema
      .parse(shop.body)
      .products.find((p) => p.name === 'Stoneware mug');
    await send('post', `/api/shop/${demo.slug}/checkout`, visitor.cookie)
      .send({
        customer: { name: 'Real Person', email: 'real.person@shop.example' },
        lines: [{ variantId: mug?.variants[0]?.id ?? '', quantity: 1 }],
      })
      .expect(201);
    const res = await send('get', `${orgPath()}/orders?limit=1`, visitor.cookie).expect(200);
    const [newest] = ordersResponseSchema.parse(res.body).orders;
    expect(newest?.customer).toEqual({ name: 'R. P.', email: null });
    expect(JSON.stringify(res.body)).not.toMatch(/Real Person|real\.person/);
  });

  it('can sign out', async () => {
    const someone = await lookAround();
    await send('post', '/api/auth/logout', someone.cookie).expect(204);
    await send('post', '/api/auth/refresh', someone.cookie).expect(401);
  });

  it('is limited to 10 visits an hour from one address', async () => {
    const limited = createApp({
      ...testAppConfig,
      logger: log.logger,
      readinessChecks: [],
      rateLimitStore: createMemoryRateLimitStore(),
    });
    const visit = () =>
      request(limited).post('/api/auth/demo').set('Sec-Fetch-Site', 'same-origin');
    for (let i = 0; i < 10; i += 1) await visit().expect(200);
    await visit().expect(429);
  });
});

describe('the demo password', () => {
  it('can’t be used: nobody knows it', async () => {
    const res = await send('post', '/api/auth/login').send({
      email: DEMO_VISITOR.email,
      password: 'demo-password-for-tests',
    });
    expect(res.status).toBe(401);
  });
});

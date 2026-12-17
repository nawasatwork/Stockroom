// Every route the API has, and who may call it. The list of routes comes from the router
// itself: a new one makes this test fail until its rule is written down here.
import { randomBytes } from 'node:crypto';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import { Types } from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { connectMongo, disconnectMongo } from '../src/db/mongo.ts';
import { createSecretBox } from '../src/lib/secret-box.ts';
import { createSimulatedProvider } from '../src/modules/payments/simulated/simulated-provider.ts';
import { V1_ROUTES } from '../src/modules/public-api/v1.ts';
import { DEMO_VISITOR } from '../src/demo/demo.ts';
import { UserModel } from '../src/modules/users/user.model.ts';
import { ACCESS_COOKIE } from '../src/modules/auth/cookies.ts';
import { cookieHeader, cookieValue } from './helpers/cookies.ts';
import { testAppConfig } from './helpers/app-config.ts';
import { createMemoryStorage } from './helpers/memory-storage.ts';
import { captureLogger } from './helpers/capture-logger.ts';
import { startMongoReplicaSet } from './helpers/mongo.ts';
import { codeOf, orgFixtures, type Method, type TestUser } from './helpers/org-fixtures.ts';

/**
 * - `public`: anyone. Limited per address, and it names no account.
 * - `signed-in`: any account.
 * - `member`, `admin`, `owner`: at least this role in the shop. Others get 403, and
 *   people outside the shop 404.
 * - `key`: an API key with the route's permission (public-api.test.ts).
 * - `scheduler`: Vercel's secret (maintenance.test.ts).
 */
type Rule = 'public' | 'signed-in' | 'member' | 'admin' | 'owner' | 'key' | 'scheduler';

const ORG = '/api/orgs/:orgId';
const RULES: Record<string, Rule> = {
  'get /api/health': 'public',
  'get /api/ready': 'public',
  'post /api/auth/register': 'public',
  'post /api/auth/verify-email': 'public',
  'post /api/auth/forgot-password': 'public',
  'post /api/auth/reset-password': 'public',
  'post /api/auth/login': 'public',
  'post /api/auth/demo': 'public',
  // These two go by the refresh token in their own cookie.
  'post /api/auth/refresh': 'public',
  'post /api/auth/logout': 'public',
  'get /api/shop/:slug/': 'public',
  'get /api/shop/:slug/products': 'public',
  'post /api/shop/:slug/checkout': 'public',
  'post /api/shop/:slug/orders/lookup': 'public',
  'get /api/shop/:slug/payments/simulated/:sessionId': 'public',
  'post /api/shop/:slug/payments/simulated/:sessionId/:action': 'public',

  'post /api/auth/resend-verification': 'signed-in',
  'get /api/me': 'signed-in',
  'get /api/me/sessions': 'signed-in',
  'post /api/me/sessions/revoke-others': 'signed-in',
  'delete /api/me/sessions/:id': 'signed-in',
  'post /api/orgs': 'signed-in',
  'post /api/invites/accept': 'signed-in',

  [`get ${ORG}/`]: 'member',
  [`get ${ORG}/members`]: 'member',
  [`get ${ORG}/products`]: 'member',
  [`get ${ORG}/products/:productId`]: 'member',
  [`post ${ORG}/variants/:variantId/stock-adjustments`]: 'member',
  [`get ${ORG}/stock-movements`]: 'member',
  [`get ${ORG}/orders`]: 'member',
  [`post ${ORG}/orders`]: 'member',
  [`get ${ORG}/orders/:orderId`]: 'member',
  [`get ${ORG}/stream`]: 'member',
  [`delete ${ORG}/stream/:streamId`]: 'member',
  // Anyone may leave; removing others is checked in the service (orgs.test.ts).
  [`delete ${ORG}/members/:userId`]: 'member',
  // Refunds need an owner or admin, which the service checks (refunds.test.ts).
  [`post ${ORG}/orders/:orderId/transitions`]: 'member',

  [`post ${ORG}/products`]: 'admin',
  [`patch ${ORG}/products/:productId`]: 'admin',
  [`post ${ORG}/products/:productId/image-uploads`]: 'admin',
  [`post ${ORG}/products/:productId/images`]: 'admin',
  [`put ${ORG}/products/:productId/images/order`]: 'admin',
  [`delete ${ORG}/products/:productId/images/:imageId`]: 'admin',
  [`post ${ORG}/products/:productId/variants`]: 'admin',
  [`patch ${ORG}/products/:productId/variants/:variantId`]: 'admin',
  [`delete ${ORG}/products/:productId/variants/:variantId`]: 'admin',
  [`get ${ORG}/audit`]: 'admin',
  [`get ${ORG}/invites`]: 'admin',
  [`post ${ORG}/invites`]: 'admin',
  [`delete ${ORG}/invites/:inviteId`]: 'admin',
  [`get ${ORG}/imports`]: 'admin',
  [`post ${ORG}/imports`]: 'admin',
  [`get ${ORG}/imports/:importId`]: 'admin',
  [`get ${ORG}/imports/:importId/rows`]: 'admin',
  [`post ${ORG}/imports/:importId/check`]: 'admin',
  [`post ${ORG}/imports/:importId/apply`]: 'admin',
  [`post ${ORG}/imports/:importId/cancel`]: 'admin',
  [`get ${ORG}/webhooks`]: 'admin',
  [`post ${ORG}/webhooks`]: 'admin',
  [`patch ${ORG}/webhooks/:webhookId`]: 'admin',
  [`delete ${ORG}/webhooks/:webhookId`]: 'admin',
  [`post ${ORG}/webhooks/:webhookId/secret`]: 'admin',
  [`post ${ORG}/webhooks/:webhookId/test`]: 'admin',
  [`get ${ORG}/webhooks/:webhookId/deliveries`]: 'admin',
  [`post ${ORG}/webhooks/:webhookId/deliveries/:deliveryId/again`]: 'admin',
  [`get ${ORG}/api-keys`]: 'admin',
  [`post ${ORG}/api-keys`]: 'admin',
  [`delete ${ORG}/api-keys/:keyId`]: 'admin',

  [`patch ${ORG}/`]: 'owner',
  [`patch ${ORG}/members/:userId`]: 'owner',

  'get /api/cron/maintenance': 'scheduler',
};

const log = captureLogger();
const app = createApp({
  ...testAppConfig,
  logger: log.logger,
  readinessChecks: [],
  cronSecret: 'a-scheduler-secret-of-32-characters',
  paymentProvider: createSimulatedProvider({ appOrigin: testAppConfig.appOrigin }),
  liveUpdates: null,
  // On, so that no route stops early with "not set up on this server".
  storage: createMemoryStorage(),
  secretBox: createSecretBox({ key: randomBytes(32).toString('base64url') }),
});
const { user, api, createOrg, addMember } = orgFixtures(app);

/** The router's own list. A sub-router doesn't tell its address, so it is tried out. */
interface Layer {
  route?: { path: string; methods: Record<string, boolean> };
  handle: { stack?: Layer[] };
  path?: string;
  match(path: string): boolean;
}
const MOUNTS = [
  ['/api', '/api/x'],
  ['/orgs/:orgId', '/orgs/x/y'],
  ['/shop/:slug', '/shop/x/y'],
] as const;

function routesIn(stack: Layer[], before = ''): string[] {
  return stack.flatMap((layer) => {
    const { route, handle } = layer;
    if (route !== undefined) {
      return Object.keys(route.methods).map((method) => `${method} ${before}${route.path}`);
    }
    if (handle.stack === undefined) return [];
    const mount = MOUNTS.find(([, example]) => layer.match(example) && layer.path !== '');
    return routesIn(handle.stack, before + (mount?.[0] ?? ''));
  });
}

const routes = routesIn((app as unknown as { router: { stack: Layer[] } }).router.stack);
// The public API's routes have a list of their own, checked against the router in
// public-api-writes.test.ts.
const keyRoutes = V1_ROUTES.map(({ method, path }) => `${method} /api/v1${path}`);

let replSet: MongoMemoryReplSet;
let owner: TestUser;
let admin: TestUser;
let staff: TestUser;
let outsider: TestUser;
/** A visitor looking around the demo: an admin, with a read-only session (ADR 0030). */
let visitor: TestUser;
let apiKey: string;
/** Real ids where a route needs something to exist; a new id for everything else. */
const ids: Record<string, string> = {};

beforeAll(async () => {
  replSet = await startMongoReplicaSet();
  await connectMongo(replSet.getUri('stockroom_routes_test'), log.logger);
  owner = await user('Olivia');
  admin = await user('Adam');
  staff = await user('Sam');
  outsider = await user('Otto');
  const orgId = await createOrg(owner, 'Route Shop');
  await addMember(orgId, admin, 'admin');
  await addMember(orgId, staff, 'staff');
  await createOrg(outsider, 'Other Shop');
  const member = await user('Visitor');
  await addMember(orgId, member, 'admin');
  await UserModel.updateOne({ _id: member.id }, { $set: { email: DEMO_VISITOR.email } });
  const demo = await request(app).post('/api/auth/demo').set('Sec-Fetch-Site', 'same-origin');
  expect(demo.status).toBe(200);
  visitor = {
    ...member,
    cookie: cookieHeader({ [ACCESS_COOKIE]: cookieValue(demo, ACCESS_COOKIE) }),
  };

  const org = await api(owner, 'patch', `/orgs/${orgId}`).send({ shopOpen: true }).expect(200);
  const product = await api(owner, 'post', `/orgs/${orgId}/products`)
    .send({ name: 'Mug', status: 'active', variant: { sku: 'MUG-1', priceMinor: 900 } })
    .expect(201);
  const key = await api(owner, 'post', `/orgs/${orgId}/api-keys`)
    .send({
      name: 'Till',
      scopes: ['products:read', 'products:write', 'orders:read', 'orders:write'],
    })
    .expect(201);
  apiKey = (key.body as { secret: string }).secret;
  const { id, variants } = product.body as { id: string; variants: { id: string }[] };
  Object.assign(ids, {
    orgId,
    productId: id,
    variantId: variants[0]?.id,
    slug: (org.body as { org: { slug: string } }).org.slug,
  });
});

afterAll(async () => {
  await disconnectMongo();
  await replSet.stop();
});

/** Splits "get /api/orgs/:orgId/x" and fills in the ids. */
function target(route: string): { method: Method; path: string } {
  const [method = '', pattern = ''] = route.split(' ');
  const path = pattern
    .replace(/^\/api/, '')
    .replace(/:(\w+)/g, (_, name: string) => ids[name] ?? new Types.ObjectId().toString());
  return { method: method as Method, path };
}

const withRule = (...rules: Rule[]) =>
  Object.keys(RULES).filter((route) => rules.some((rule) => RULES[route] === rule));

async function statusFor(who: TestUser | undefined, route: string): Promise<number> {
  const { method, path } = target(route);
  const res = await api(who, method, path).send(method === 'get' ? undefined : {});
  return res.status;
}

describe('every route', () => {
  it('has a rule, and every rule has a route', () => {
    const own = routes.filter((route) => !route.startsWith('get /api/openapi.json'));
    const known = [...Object.keys(RULES), ...keyRoutes.map((route) => route.replace('/v1', ''))];
    expect(own.sort()).toEqual(known.sort());
  });

  it.each(withRule('signed-in', 'member', 'admin', 'owner'))(
    'asks a stranger to sign in: %s',
    async (route) => {
      expect(await statusFor(undefined, route)).toBe(401);
    },
  );

  it.each(withRule('member', 'admin', 'owner'))(
    'does not exist for the owner of another shop: %s',
    async (route) => {
      expect(await statusFor(outsider, route)).toBe(404);
    },
  );

  it.each(withRule('admin', 'owner'))('is closed to staff: %s', async (route) => {
    expect(await statusFor(staff, route)).toBe(403);
  });

  it.each(withRule('owner'))('is closed to admins: %s', async (route) => {
    expect(await statusFor(admin, route)).toBe(403);
  });

  it.each([
    ...withRule('member').map((route) => ['staff', route] as const),
    ...withRule('admin').map((route) => ['admin', route] as const),
    ...withRule('owner').map((route) => ['owner', route] as const),
  ])('lets %s in: %s', async (role, route) => {
    // An empty body or an unknown id: 400 or 404, but not "you may not".
    const who = { staff, admin, owner }[role];
    expect([401, 403]).not.toContain(await statusFor(who, route));
  });

  // ADR 0030: one rule in front of every route the dashboard's cookies reach. The public
  // shop, the scheduler and the public API come before it and never look at a session.
  const SESSIONLESS = /^\w+ \/api\/(shop|cron)\//;
  const DEMO_MAY = [
    'post /api/auth/refresh',
    'post /api/auth/logout',
    'post /api/auth/register',
    'post /api/auth/login',
    'post /api/auth/verify-email',
    'post /api/auth/forgot-password',
    'post /api/auth/reset-password',
  ];
  const changes = Object.keys(RULES).filter(
    (route) => !route.startsWith('get ') && !SESSIONLESS.test(route),
  );

  it.each(changes.filter((route) => !DEMO_MAY.includes(route)))(
    'is read-only for a demo visitor: %s',
    async (route) => {
      const { method, path } = target(route);
      const res = await api(visitor, method, path).send({});
      expect([res.status, codeOf(res)]).toEqual([403, 'DEMO_READ_ONLY']);
    },
  );

  it.each(DEMO_MAY)('lets a demo visitor through: %s', async (route) => {
    const { method, path } = target(route);
    const res = await api(visitor, method, path).send({});
    expect(res.status === 403 && codeOf(res) === 'DEMO_READ_ONLY').toBe(false);
  });

  it('keeps the scheduler’s route to the scheduler', async () => {
    expect(await statusFor(owner, 'get /api/cron/maintenance')).toBe(401);
  });
});

/** What an attacker, or a broken program, sends instead of what we expect. */
const BAD_BODIES: [string, unknown][] = [
  ['a list', []],
  ['operators', { $where: 'sleep(1000)', $gt: '' }],
  ['operators as values', everyField({ $ne: null })],
  ['lists as values', everyField([{ $gt: '' }])],
  ['huge numbers', everyField(1e308)],
  ['zero bytes', everyField('a\u0000b')],
  ['a prototype', JSON.parse('{"__proto__":{"role":"owner"},"constructor":{"prototype":{}}}')],
];
const BAD_QUERY =
  '?q[$ne]=x&q=%00&status[$gt]=&status=a&status=b&limit=1e9&cursor=%24ne&before=-1&sku[$ne]=&sku=%00&since=x';

function everyField(value: unknown): Record<string, unknown> {
  const names =
    'email password name token currency role status sku title priceMinor quantity reason delta to lines customer variant variantId url events scopes expiresAt description imageIds uploadId contentType size fileName enabled note shopOpen';
  return Object.fromEntries(names.split(' ').map((name) => [name, value]));
}

describe('bad input', () => {
  const targets = [
    ...Object.keys(RULES).filter((route) => !route.endsWith('/auth/logout')),
    ...keyRoutes,
  ];

  it.each(targets)('is refused, and never breaks anything: %s', async (route) => {
    const { method, path } = target(route);
    const send = (to: string) => {
      const req = api(owner, method, to).set('Idempotency-Key', 'bad-input');
      return route.includes('/v1/') ? req.set('Authorization', `Bearer ${apiKey}`) : req;
    };
    const answers: [string, number][] = [['query', (await send(path + BAD_QUERY)).status]];
    if (method !== 'get') {
      for (const [name, body] of BAD_BODIES) {
        const res = await send(path).send(body as object);
        answers.push([name, res.status]);
      }
    }
    const broken = log.lines.filter((line) => line.level >= 50).map((line) => line.err ?? line.msg);
    log.lines.length = 0;
    expect({ answers: answers.filter(([, status]) => status >= 500), broken }).toEqual({
      answers: [],
      broken: [],
    });
  });

  it.each([...Object.keys(RULES), ...keyRoutes].filter((route) => /:\w*(id|slug)\b/i.test(route)))(
    'in the address is "not found": %s',
    async (route) => {
      const { method } = target(route);
      for (const id of ['%24ne', '%00', '..%2f..%2fme', 'x'.repeat(5000), '[object Object]']) {
        const path = route
          .slice(route.indexOf(' ') + 1)
          .replace(/^\/api/, '')
          .replace(':orgId', ids.orgId ?? '')
          .replace(/:\w+/g, encodeURI(decodeURIComponent(id)).replaceAll('/', '%2f'));
        const res = await api(owner, method, path).set('Authorization', `Bearer ${apiKey}`);
        expect(res.status, id).toBeLessThan(500);
      }
    },
  );

  it('is refused when it is too large, everywhere', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ email: 'a'.repeat(101 * 1024) }));
    expect(res.status).toBe(413);
  });

  it('did not change who owns the shop', async () => {
    const res = await api(owner, 'get', `/orgs/${ids.orgId ?? ''}/members`);
    const { members } = res.body as { members: { role: string }[] };
    // Two admins: Adam, and the demo visitor.
    expect(members.map(({ role }) => role).sort()).toEqual(['admin', 'admin', 'owner', 'staff']);
  });
});

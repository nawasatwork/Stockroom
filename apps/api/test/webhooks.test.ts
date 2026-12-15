// Outgoing webhooks over HTTP (ADR 0024), with a real receiver on this machine: signed
// deliveries, retries, the dead-letter list, endpoints that turn themselves off, and who
// may see or change any of it.
import { createHmac, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  ORDER_EVENT_TYPES,
  orderSchema,
  problemDetailsSchema,
  productSchema,
  WEBHOOK_FAILURES_TO_DISABLE,
  webhookDeliveriesResponseSchema,
  webhookDeliverySchema,
  webhookEndpointSchema,
  webhooksResponseSchema,
  webhookWithSecretSchema,
  type WebhookDelivery,
} from '@stockroom/shared';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { connectMongo, disconnectMongo } from '../src/db/mongo.ts';
import { settleBackgroundTasks } from '../src/lib/background.ts';
import { createSecretBox } from '../src/lib/secret-box.ts';
import { unscoped, withTenant } from '../src/lib/tenant-context.ts';
import { AuditEventModel } from '../src/modules/audit/audit.model.ts';
import { SessionModel } from '../src/modules/auth/session.model.ts';
import { ProductModel } from '../src/modules/catalogue/product.model.ts';
import { StockMovementModel } from '../src/modules/catalogue/stock-movement.model.ts';
import { VariantModel } from '../src/modules/catalogue/variant.model.ts';
import { EventModel } from '../src/modules/events/event.model.ts';
import { createJobHandlers } from '../src/modules/jobs/handlers.ts';
import { JobModel } from '../src/modules/jobs/job.model.ts';
import type { JobQueue } from '../src/modules/jobs/queue.ts';
import { createJobRunner } from '../src/modules/jobs/runner.ts';
import { CounterModel } from '../src/modules/orders/counter.model.ts';
import { OrderModel } from '../src/modules/orders/order.model.ts';
import { MembershipModel } from '../src/modules/orgs/membership.model.ts';
import { OrganisationModel } from '../src/modules/orgs/organisation.model.ts';
import { UserModel } from '../src/modules/users/user.model.ts';
import { WEBHOOK_RETRY_DELAYS_MS } from '../src/modules/webhooks/deliver.ts';
import { createWebhookSender } from '../src/modules/webhooks/sender.ts';
import {
  WebhookDeliveryModel,
  WebhookEndpointModel,
} from '../src/modules/webhooks/webhook.model.ts';
import { TEST_APP_ORIGIN, testAppConfig } from './helpers/app-config.ts';
import { captureLogger } from './helpers/capture-logger.ts';
import { createMemoryMailer } from './helpers/memory-mailer.ts';
import { unlimitedRateLimitStore } from './helpers/memory-rate-limit-store.ts';
import { startMongoReplicaSet } from './helpers/mongo.ts';
import { codeOf, orgFixtures, type TestUser } from './helpers/org-fixtures.ts';
import { describeTenantScopedModel, type ScopedModel } from './helpers/tenant-scoped-suite.ts';

// ---------------------------------------------------------------------------------------
// A receiver, and a job runner whose clock the tests move

interface Received {
  id: string;
  timestamp: string;
  signatures: string[];
  body: string;
}

let receiver: Server;
let url = '';
const received: Received[] = [];
/** Status codes for the next calls; 200 when empty. */
const answers: number[] = [];

/** How far ahead of the real time the runner's clock is. */
let skipped = 0;
const skip = (ms: number) => {
  skipped += ms;
};
const rung: string[] = [];
const queue: JobQueue = {
  ring(jobId) {
    rung.push(jobId);
    return Promise.resolve();
  },
};
const log = captureLogger();
const secretBox = createSecretBox({ key: randomBytes(32).toString('base64url') });
const webhookSender = createWebhookSender({ allowPrivate: true });
const handlers = createJobHandlers({
  queue,
  secretBox,
  webhookSender,
  storage: null,
  mailer: createMemoryMailer(),
  appOrigin: TEST_APP_ORIGIN,
  rateLimitStore: unlimitedRateLimitStore,
});
const runner = createJobRunner({
  queue,
  handlers,
  logger: log.logger,
  now: () => new Date(Date.now() + skipped),
});
const config = { ...testAppConfig, logger: log.logger, readinessChecks: [], jobQueue: queue };
const app = createApp({ ...config, secretBox, webhookSender });
const { user, api, createOrg, addMember } = orgFixtures(app);

/** Runs every job that is due, including the ones those create. */
async function work(): Promise<void> {
  await settleBackgroundTasks();
  await runner.runDue();
  await settleBackgroundTasks();
}

/** Moves the clock past every wait, until nothing is left to try. */
async function workUntilDone(): Promise<void> {
  for (let i = 0; i <= WEBHOOK_RETRY_DELAYS_MS.length; i += 1) {
    await work();
    skip(13 * 60 * 60 * 1000);
  }
}

let replSet: MongoMemoryReplSet;

beforeAll(async () => {
  receiver = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      received.push({
        id: String(req.headers['webhook-id']),
        timestamp: String(req.headers['webhook-timestamp']),
        signatures: String(req.headers['webhook-signature']).split(' '),
        body,
      });
      res.writeHead(answers.shift() ?? 200).end('<b>noted</b>');
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${String((receiver.address() as AddressInfo).port)}/hook?key=s3cret`;

  replSet = await startMongoReplicaSet();
  await connectMongo(replSet.getUri('stockroom_webhooks_test'), captureLogger().logger);
  for (const m of [UserModel, SessionModel, OrganisationModel, MembershipModel]) {
    await m.syncIndexes();
  }
  for (const m of [ProductModel, VariantModel, StockMovementModel, OrderModel, CounterModel]) {
    await m.syncIndexes();
  }
  for (const m of [EventModel, JobModel, AuditEventModel]) await m.syncIndexes();
  for (const m of [WebhookEndpointModel, WebhookDeliveryModel]) await m.syncIndexes();
});

afterAll(async () => {
  await settleBackgroundTasks();
  receiver.close();
  await disconnectMongo();
  await replSet.stop();
});

beforeEach(async () => {
  await settleBackgroundTasks();
  await JobModel.deleteMany({});
  await AuditEventModel.deleteMany({});
  await unscoped('test clean-up across shops', async () => {
    await EventModel.deleteMany({});
    await OrderModel.deleteMany({});
    await WebhookEndpointModel.deleteMany({});
    await WebhookDeliveryModel.deleteMany({});
  });
  received.length = 0;
  answers.length = 0;
  log.lines.length = 0;
  skipped = 0;
});

describeTenantScopedModel(WebhookEndpointModel as unknown as ScopedModel, () => ({
  url: 'https://example.com',
  events: ['order.paid'],
  secret: 'sealed',
}));
describeTenantScopedModel(WebhookDeliveryModel as unknown as ScopedModel, () => ({
  endpointId: new Types.ObjectId(),
  messageId: 'msg_1',
  type: 'order.paid',
  body: '{}',
  createdAt: new Date(),
}));

// ---------------------------------------------------------------------------------------
// Fixtures

interface TestShop {
  owner: TestUser;
  orgId: string;
  mug: string;
}

let shops = 0;

async function shop(): Promise<TestShop> {
  shops += 1;
  const owner = await user(`Hook${String(shops)}`);
  const orgId = await createOrg(owner, `Hook Shop ${String(shops)}`);
  const res = await api(owner, 'post', `/orgs/${orgId}/products`)
    .send({ name: 'Mug', status: 'active', variant: { sku: 'MUG', priceMinor: 1250, onHand: 50 } })
    .expect(201);
  return { owner, orgId, mug: productSchema.parse(res.body).variants[0]?.id ?? '' };
}

async function endpoint(s: TestShop, events: string[] = [...ORDER_EVENT_TYPES]) {
  const res = await api(s.owner, 'post', `/orgs/${s.orgId}/webhooks`)
    .send({ url, events })
    .expect(201);
  const { endpoint: created, secret } = webhookWithSecretSchema.parse(res.body);
  return { id: created.id, path: `/orgs/${s.orgId}/webhooks/${created.id}`, secret };
}

async function placeOrder(s: TestShop) {
  const res = await api(s.owner, 'post', `/orgs/${s.orgId}/orders`)
    .send({ customer: { name: 'Ann Customer' }, lines: [{ variantId: s.mug, quantity: 1 }] })
    .expect(201);
  return orderSchema.parse(res.body);
}

async function deliveries(s: TestShop, path: string, query = ''): Promise<WebhookDelivery[]> {
  const res = await api(s.owner, 'get', `${path}/deliveries${query}`).expect(200);
  return webhookDeliveriesResponseSchema.parse(res.body).deliveries;
}

async function readEndpoint(s: TestShop, id: string) {
  const res = await api(s.owner, 'get', `/orgs/${s.orgId}/webhooks`).expect(200);
  return webhooksResponseSchema.parse(res.body).endpoints.find((e) => e.id === id);
}

/** What a receiver does, written without our code. */
function verifies(secret: string, message: Received | undefined): boolean {
  if (message === undefined) return false;
  const key = Buffer.from(secret.replace('whsec_', ''), 'base64');
  const content = `${message.id}.${message.timestamp}.${message.body}`;
  const expected = `v1,${createHmac('sha256', key).update(content).digest('base64')}`;
  return message.signatures.includes(expected);
}

const auditActions = async () =>
  (
    await AuditEventModel.find({ action: /^webhook/ })
      .sort({ _id: 1 })
      .lean()
  ).map((e) => e.action);

// ---------------------------------------------------------------------------------------

describe('delivering an event', () => {
  it('sends a signed message and writes down the answer', async () => {
    const s = await shop();
    const hook = await endpoint(s);
    const order = await placeOrder(s);
    await work();

    expect(received).toHaveLength(1);
    const [message] = received;
    expect(verifies(hook.secret, message)).toBe(true);
    expect(Math.abs(Number(message?.timestamp) - Date.now() / 1000)).toBeLessThan(30);
    expect(JSON.parse(message?.body ?? '')).toMatchObject({
      type: 'order.created',
      version: 1,
      shopId: s.orgId,
      data: {
        previousStatus: null,
        order: { id: order.id, number: order.number, status: 'pending', totalMinor: 1250 },
      },
    });
    expect(message?.body).not.toContain('Ann');

    const [delivery] = await deliveries(s, hook.path);
    expect(delivery).toMatchObject({
      status: 'delivered',
      type: 'order.created',
      messageId: message?.id,
      body: message?.body,
      nextAttemptAt: null,
      attempts: [{ statusCode: 200, error: null, response: '<b>noted</b>' }],
    });
    // The receiver's key is in the URL: it stays out of our logs.
    expect(JSON.stringify(log.lines)).not.toContain('s3cret');
    expect(JSON.stringify(log.lines)).not.toContain(hook.secret);
  });

  it('sends only what an endpoint asked for, to every endpoint that did', async () => {
    const s = await shop();
    const paid = await endpoint(s, ['order.paid']);
    const all = await endpoint(s);
    const order = await placeOrder(s);
    await api(s.owner, 'post', `/orgs/${s.orgId}/orders/${order.id}/transitions`)
      .send({ to: 'paid', reason: '' })
      .expect(200);
    await work();

    expect((await deliveries(s, paid.path)).map((d) => d.type)).toEqual(['order.paid']);
    expect((await deliveries(s, all.path)).map((d) => d.type).sort()).toEqual([
      'order.created',
      'order.paid',
    ]);
    // The same event has the same id everywhere; each endpoint its own signature.
    const ofPaid = received.filter((m) => m.body.includes('"type":"order.paid"'));
    expect(new Set(ofPaid.map((m) => m.id)).size).toBe(1);
    expect(ofPaid.filter((m) => verifies(paid.secret, m))).toHaveLength(1);
    expect(ofPaid.filter((m) => verifies(all.secret, m))).toHaveLength(1);
  });

  it('never tells another shop', async () => {
    const [s, other] = [await shop(), await shop()];
    const hook = await endpoint(other);
    await placeOrder(s);
    await work();
    expect(received).toEqual([]);
    expect(await deliveries(other, hook.path)).toEqual([]);
  });

  it('creates one delivery when the dispatch runs twice', async () => {
    const s = await shop();
    const hook = await endpoint(s);
    await placeOrder(s);
    await work();
    const dispatch = await JobModel.findOne({ type: 'event.dispatch' });
    await JobModel.updateOne({ _id: dispatch?._id }, { $set: { status: 'pending' } });
    await work();
    expect(await deliveries(s, hook.path)).toHaveLength(1);
    expect(received).toHaveLength(1);
  });
});

describe('when the receiver fails', () => {
  it('tries again with the same id and body, and a fresh signature', async () => {
    const s = await shop();
    const hook = await endpoint(s);
    await placeOrder(s);
    answers.push(500, 302);
    await work();
    const [waiting] = await deliveries(s, hook.path);
    expect(waiting).toMatchObject({ status: 'pending', attempts: [{ statusCode: 500 }] });
    expect(waiting?.nextAttemptAt).not.toBeNull();

    skip(7_000);
    await work();
    skip(7 * 60_000);
    await work();
    const [delivery] = await deliveries(s, hook.path);
    expect(delivery?.status).toBe('delivered');
    expect(delivery?.attempts.map((a) => a.statusCode)).toEqual([500, 302, 200]);
    expect(new Set(received.map((m) => m.id)).size).toBe(1);
    expect(new Set(received.map((m) => m.body)).size).toBe(1);
    expect(received.every((m) => verifies(hook.secret, m))).toBe(true);
  });

  it('gives up after eight attempts, and sends again when asked', async () => {
    const s = await shop();
    const hook = await endpoint(s);
    await placeOrder(s);
    answers.push(...Array.from({ length: 8 }, () => 503));
    await workUntilDone();
    expect(received).toHaveLength(8);
    const [dead] = await deliveries(s, hook.path, '?status=dead');
    expect(dead).toMatchObject({ status: 'dead', nextAttemptAt: null });
    expect(dead?.attempts).toHaveLength(8);

    const again = `${hook.path}/deliveries/${dead?.id ?? ''}/again`;
    const res = await api(s.owner, 'post', again).expect(202);
    expect(webhookDeliverySchema.parse(res.body).status).toBe('pending');
    expect(codeOf(await api(s.owner, 'post', again).expect(409))).toBe('DELIVERY_PENDING');
    await work();
    expect(await deliveries(s, hook.path, '?status=dead')).toEqual([]);
    const [delivered] = await deliveries(s, hook.path);
    expect(delivered?.status).toBe('delivered');
    expect(delivered?.attempts).toHaveLength(9);
    expect(received.at(-1)?.id).toBe(received[0]?.id);
  });

  it('turns the endpoint off after three dead deliveries in a row, and says so', async () => {
    const s = await shop();
    const hook = await endpoint(s, ['order.created']);
    for (let i = 0; i < WEBHOOK_FAILURES_TO_DISABLE; i += 1) {
      expect((await readEndpoint(s, hook.id))?.enabled).toBe(true);
      await placeOrder(s);
      answers.push(...Array.from({ length: 8 }, () => 500));
      await workUntilDone();
    }
    expect(await readEndpoint(s, hook.id)).toMatchObject({
      enabled: false,
      disabledReason: 'failures',
    });
    expect(await auditActions()).toEqual(['webhook.created', 'webhook.disabled']);
    const event = await AuditEventModel.findOne({ action: 'webhook.disabled' }).lean();
    expect(event?.actorUserId).toBeNull();
    expect(JSON.stringify(event)).not.toContain('s3cret');

    // Off means off: nothing is sent, tested or sent again.
    received.length = 0;
    await placeOrder(s);
    await work();
    expect(received).toEqual([]);
    const test = await api(s.owner, 'post', `${hook.path}/test`).expect(409);
    expect(codeOf(test)).toBe('WEBHOOK_DISABLED');

    // On again, with a clean slate: one more failure doesn't turn it off.
    await api(s.owner, 'patch', hook.path).send({ enabled: true }).expect(200);
    await placeOrder(s);
    answers.push(...Array.from({ length: 8 }, () => 500));
    await workUntilDone();
    expect((await readEndpoint(s, hook.id))?.enabled).toBe(true);
  });

  it('starts counting again after a success', async () => {
    const s = await shop();
    const hook = await endpoint(s, ['order.created']);
    for (const outcome of [500, 500, 200, 500, 500]) {
      await placeOrder(s);
      if (outcome === 500) answers.push(...Array.from({ length: 8 }, () => 500));
      await workUntilDone();
    }
    expect((await readEndpoint(s, hook.id))?.enabled).toBe(true);
  });

  it('turns it off at once when the receiver answers 410 Gone', async () => {
    const s = await shop();
    const hook = await endpoint(s);
    await placeOrder(s);
    answers.push(410);
    await work();
    expect(await readEndpoint(s, hook.id)).toMatchObject({
      enabled: false,
      disabledReason: 'gone',
    });
    expect((await deliveries(s, hook.path))[0]?.status).toBe('dead');
  });

  it('does not blame the receiver when we could not send', async () => {
    const s = await shop();
    const hook = await endpoint(s, ['order.created']);
    for (let i = 0; i < WEBHOOK_FAILURES_TO_DISABLE; i += 1) await placeOrder(s);
    await work(); // delivered: 3
    // The key was lost: the stored secret can't be read.
    await withTenant(s.orgId, () =>
      WebhookEndpointModel.updateOne({ orgId: s.orgId }, { $set: { secret: 'v1.0.0.0' } }),
    );
    received.length = 0;
    for (let i = 0; i < WEBHOOK_FAILURES_TO_DISABLE; i += 1) await placeOrder(s);
    await work();
    expect(received).toEqual([]);
    const dead = await deliveries(s, hook.path, '?status=dead');
    expect(dead).toHaveLength(3);
    expect(dead[0]?.attempts).toMatchObject([
      { statusCode: null, error: 'The signing secret can’t be read' },
    ]);
    expect((await readEndpoint(s, hook.id))?.enabled).toBe(true);
  });
});

describe('managing endpoints', () => {
  it('shows the secret once, and stores it encrypted', async () => {
    const s = await shop();
    const hook = await endpoint(s);
    expect(hook.secret).toMatch(/^whsec_/);
    const list = await api(s.owner, 'get', `/orgs/${s.orgId}/webhooks`).expect(200);
    expect(webhooksResponseSchema.parse(list.body).available).toBe(true);
    expect(list.text).not.toContain('whsec_');
    expect(list.text).not.toContain('v1.');
    const stored = await withTenant(s.orgId, () =>
      WebhookEndpointModel.findOne({ orgId: s.orgId }).lean(),
    );
    expect(stored?.secret).toMatch(/^v1\./);
    expect(JSON.stringify(stored)).not.toContain(hook.secret);
  });

  it('signs with both secrets for a day after one was replaced', async () => {
    const s = await shop();
    const hook = await endpoint(s);
    const res = await api(s.owner, 'post', `${hook.path}/secret`).send({}).expect(200);
    const replaced = webhookWithSecretSchema.parse(res.body);
    expect(replaced.secret).not.toBe(hook.secret);
    expect(replaced.endpoint.previousSecretUntil).not.toBeNull();

    await placeOrder(s);
    await work();
    expect(received[0]?.signatures).toHaveLength(2);
    expect(verifies(hook.secret, received[0])).toBe(true);
    expect(verifies(replaced.secret, received[0])).toBe(true);

    await withTenant(s.orgId, () =>
      WebhookEndpointModel.updateOne(
        { orgId: s.orgId },
        { $set: { previousSecretUntil: new Date(Date.now() - 1) } },
      ),
    );
    await placeOrder(s);
    await work();
    expect(verifies(hook.secret, received[1])).toBe(false);
    expect(verifies(replaced.secret, received[1])).toBe(true);
    expect((await readEndpoint(s, hook.id))?.previousSecretUntil).toBeNull();
  });

  it('changes the events and the address, and records it without the address', async () => {
    const s = await shop();
    const hook = await endpoint(s);
    const res = await api(s.owner, 'patch', hook.path)
      .send({ url: `${url}&more=1`, events: ['order.refunded', 'order.paid', 'order.paid'] })
      .expect(200);
    expect(webhookEndpointSchema.parse(res.body)).toMatchObject({
      url: `${url}&more=1`,
      events: ['order.paid', 'order.refunded'],
    });
    await api(s.owner, 'patch', hook.path).send({ enabled: false }).expect(200);
    expect((await readEndpoint(s, hook.id))?.disabledReason).toBe('member');
    expect(await auditActions()).toEqual(['webhook.created', 'webhook.updated', 'webhook.updated']);
    expect(JSON.stringify(await AuditEventModel.find().lean())).not.toContain('s3cret');
  });

  it('deletes an endpoint with its log, and sends nothing that was waiting', async () => {
    const s = await shop();
    const hook = await endpoint(s);
    await placeOrder(s);
    answers.push(500);
    await work();
    await api(s.owner, 'delete', hook.path).expect(204);
    await workUntilDone();
    expect(received).toHaveLength(1);
    await api(s.owner, 'get', `${hook.path}/deliveries`).expect(404);
    const left = await withTenant(s.orgId, () =>
      WebhookDeliveryModel.countDocuments({ orgId: s.orgId }),
    );
    expect(left).toBe(0);
  });

  it('allows five, also when asked for many at once', async () => {
    const s = await shop();
    const answersOf = await Promise.all(
      Array.from({ length: 7 }, () =>
        api(s.owner, 'post', `/orgs/${s.orgId}/webhooks`).send({ url, events: ['order.paid'] }),
      ),
    );
    expect(answersOf.filter((res) => res.status === 201)).toHaveLength(5);
    const refused = answersOf.filter((res) => res.status === 409);
    expect(refused.map(codeOf)).toEqual(['WEBHOOK_LIMIT', 'WEBHOOK_LIMIT']);
  });

  it('sends a test event once, which counts for nothing', async () => {
    const s = await shop();
    const hook = await endpoint(s, ['order.refunded']);
    await api(s.owner, 'post', `${hook.path}/test`).send({}).expect(202);
    await work();
    expect(JSON.parse(received[0]?.body ?? '')).toMatchObject({ type: 'webhook.test' });
    expect(verifies(hook.secret, received[0])).toBe(true);

    for (let i = 0; i < WEBHOOK_FAILURES_TO_DISABLE; i += 1) {
      answers.push(500);
      await api(s.owner, 'post', `${hook.path}/test`).send({}).expect(202);
      await work();
    }
    const all = await deliveries(s, hook.path);
    expect(all.map((d) => [d.status, d.attempts.length])).toEqual([
      ['dead', 1],
      ['dead', 1],
      ['dead', 1],
      ['delivered', 1],
    ]);
    expect((await readEndpoint(s, hook.id))?.enabled).toBe(true);
  });

  it('pages through the log', async () => {
    const s = await shop();
    const hook = await endpoint(s, ['order.created']);
    for (let i = 0; i < 3; i += 1) await placeOrder(s);
    await work();
    const res = await api(s.owner, 'get', `${hook.path}/deliveries?limit=2`).expect(200);
    const first = webhookDeliveriesResponseSchema.parse(res.body);
    expect(first.deliveries).toHaveLength(2);
    const rest = await deliveries(s, hook.path, `?limit=2&before=${first.nextCursor ?? ''}`);
    expect(rest).toHaveLength(1);
  });

  it('refuses private and unusual addresses in production settings', async () => {
    const s = await shop();
    const strict = orgFixtures(
      createApp({ ...config, secretBox, webhookSender: createWebhookSender() }),
    );
    for (const bad of ['http://example.com', 'https://127.0.0.1/', 'https://example.com:22/']) {
      const res = await strict
        .api(s.owner, 'post', `/orgs/${s.orgId}/webhooks`)
        .send({ url: bad, events: ['order.paid'] })
        .expect(400);
      expect(problemDetailsSchema.parse(res.body).errors?.[0]?.path).toBe('url');
    }
    for (const body of [
      { url: 'ftp://example.com', events: ['order.paid'] },
      { url, events: [] },
      { url, events: ['order.exploded'] },
    ]) {
      await api(s.owner, 'post', `/orgs/${s.orgId}/webhooks`).send(body).expect(400);
    }
  });

  it('is off without an encryption key', async () => {
    const s = await shop();
    const keyless = orgFixtures(createApp({ ...config, webhookSender }));
    const list = await keyless.api(s.owner, 'get', `/orgs/${s.orgId}/webhooks`).expect(200);
    expect(webhooksResponseSchema.parse(list.body).available).toBe(false);
    await keyless
      .api(s.owner, 'post', `/orgs/${s.orgId}/webhooks`)
      .send({ url, events: ['order.paid'] })
      .expect(503);
  });
});

describe('who may', () => {
  it('lets owners and admins in, not staff, and hides other shops', async () => {
    const s = await shop();
    const hook = await endpoint(s);
    await api(s.owner, 'post', `${hook.path}/test`).send({}).expect(202);
    const [delivery] = await deliveries(s, hook.path);
    const admin = await user(`Admin${String(shops)}`);
    const staff = await user(`Staff${String(shops)}`);
    await addMember(s.orgId, admin, 'admin');
    await addMember(s.orgId, staff, 'staff');
    const other = await shop();

    const calls = [
      ['get', `/orgs/${s.orgId}/webhooks`],
      ['post', `/orgs/${s.orgId}/webhooks`],
      ['patch', hook.path],
      ['post', `${hook.path}/secret`],
      ['post', `${hook.path}/test`],
      ['get', `${hook.path}/deliveries`],
      ['post', `${hook.path}/deliveries/${delivery?.id ?? ''}/again`],
      ['delete', hook.path],
    ] as const;
    for (const [method, path] of calls) {
      await api(staff, method, path).expect(403);
      await api(other.owner, method, path).expect(404);
      // Another shop's endpoint under one's own shop doesn't exist either.
      if (path.startsWith(hook.path)) {
        const mixed = path.replace(s.orgId, other.orgId);
        const body = method === 'patch' ? { enabled: false } : undefined;
        await api(other.owner, method, mixed).send(body).expect(404);
      }
    }
    await api(admin, 'get', `/orgs/${s.orgId}/webhooks`).expect(200);
    await api(admin, 'delete', hook.path).expect(204);
  });
});

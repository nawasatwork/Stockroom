// Order events and the emails they cause (ADR 0023): an order change and its event commit
// together, a dispatch that runs twice tells people once, and the customer's private link
// reaches their inbox without ever being stored in a readable form.
import { randomBytes } from 'node:crypto';
import {
  checkoutResponseSchema,
  orderSchema,
  productSchema,
  type OrderStatus,
} from '@stockroom/shared';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import { Types } from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { connectMongo, disconnectMongo } from '../src/db/mongo.ts';
import { settleBackgroundTasks } from '../src/lib/background.ts';
import { createSecretBox } from '../src/lib/secret-box.ts';
import { unscoped, withTenant } from '../src/lib/tenant-context.ts';
import { SessionModel } from '../src/modules/auth/session.model.ts';
import { ProductModel } from '../src/modules/catalogue/product.model.ts';
import { StockMovementModel } from '../src/modules/catalogue/stock-movement.model.ts';
import { VariantModel } from '../src/modules/catalogue/variant.model.ts';
import { EventModel, type OrderEventData } from '../src/modules/events/event.model.ts';
import { createJobHandlers } from '../src/modules/jobs/handlers.ts';
import { JobModel } from '../src/modules/jobs/job.model.ts';
import type { JobQueue } from '../src/modules/jobs/queue.ts';
import { createJobRunner } from '../src/modules/jobs/runner.ts';
import { ORDER_EMAILS_PER_RECIPIENT_PER_HOUR } from '../src/modules/mail/email-jobs.ts';
import { CounterModel } from '../src/modules/orders/counter.model.ts';
import { OrderModel } from '../src/modules/orders/order.model.ts';
import { MembershipModel } from '../src/modules/orgs/membership.model.ts';
import { OrganisationModel } from '../src/modules/orgs/organisation.model.ts';
import { PaymentProviderError } from '../src/modules/payments/provider.ts';
import { SimulatedPaymentModel } from '../src/modules/payments/simulated/simulated-payment.model.ts';
import { createSimulatedProvider } from '../src/modules/payments/simulated/simulated-provider.ts';
import { UserModel } from '../src/modules/users/user.model.ts';
import { createWebhookSender } from '../src/modules/webhooks/sender.ts';
import { TEST_APP_ORIGIN, testAppConfig } from './helpers/app-config.ts';
import { captureLogger } from './helpers/capture-logger.ts';
import { inlineJobs } from './helpers/inline-jobs.ts';
import { createMemoryMailer, tokenFrom } from './helpers/memory-mailer.ts';
import {
  createMemoryRateLimitStore,
  unlimitedRateLimitStore,
} from './helpers/memory-rate-limit-store.ts';
import { startMongoReplicaSet } from './helpers/mongo.ts';
import { orgFixtures, type TestUser } from './helpers/org-fixtures.ts';
import { describeTenantScopedModel, type ScopedModel } from './helpers/tenant-scoped-suite.ts';

const mailer = createMemoryMailer();
const log = captureLogger();
const secretBox = createSecretBox({ key: randomBytes(32).toString('base64url') });
const provider = createSimulatedProvider({ appOrigin: TEST_APP_ORIGIN });
const config = {
  ...testAppConfig,
  logger: log.logger,
  readinessChecks: [],
  jobQueue: inlineJobs({ mailer, secretBox, logger: log.logger }),
};
const app = createApp({ ...config, secretBox });
const payingApp = createApp({ ...config, secretBox, paymentProvider: provider });
const { user, api, createOrg } = orgFixtures(app);

let replSet: MongoMemoryReplSet;

beforeAll(async () => {
  replSet = await startMongoReplicaSet();
  await connectMongo(replSet.getUri('stockroom_events_test'), captureLogger().logger);
  for (const m of [UserModel, SessionModel, OrganisationModel, MembershipModel]) {
    await m.syncIndexes();
  }
  for (const m of [ProductModel, VariantModel, StockMovementModel, OrderModel, CounterModel]) {
    await m.syncIndexes();
  }
  for (const m of [EventModel, JobModel, SimulatedPaymentModel]) await m.syncIndexes();
});

afterAll(async () => {
  await settleBackgroundTasks();
  await disconnectMongo();
  await replSet.stop();
});

beforeEach(async () => {
  await settleBackgroundTasks();
  await JobModel.deleteMany({});
  await unscoped('test clean-up across shops', async () => {
    await EventModel.deleteMany({});
    await OrderModel.deleteMany({});
  });
  mailer.clear();
  log.lines.length = 0;
});

describeTenantScopedModel(EventModel as unknown as ScopedModel, () => ({
  type: 'order.paid',
  version: 1,
  data: {},
  createdAt: new Date(),
}));

// ---------------------------------------------------------------------------------------
// Fixtures

interface TestShop {
  owner: TestUser;
  orgId: string;
  slug: string;
  mug: string;
}

let shops = 0;

async function shop(name = 'Corner Shop'): Promise<TestShop> {
  shops += 1;
  const owner = await user(`Owner${String(shops)}`);
  const orgId = await createOrg(owner, name);
  await api(owner, 'patch', `/orgs/${orgId}`).send({ shopOpen: true }).expect(200);
  const org = await OrganisationModel.findById(orgId);
  if (org === null) throw new Error('No org');
  const res = await api(owner, 'post', `/orgs/${orgId}/products`)
    .send({
      name: 'Mug <b>big</b>',
      status: 'active',
      variant: { sku: 'MUG', priceMinor: 1250, onHand: 100 },
    })
    .expect(201);
  const mug = productSchema.parse(res.body).variants[0]?.id;
  if (mug === undefined) throw new Error('No variant');
  await settleBackgroundTasks();
  mailer.clear();
  return { owner, orgId, slug: org.slug, mug };
}

const ann = { name: 'Ann Customer', email: 'ann@example.com' };

/** A visitor's checkout. Background work is left running: see `settled`. */
const checkout = (s: TestShop, on = app, customer = ann) =>
  request(on)
    .post(`/api/shop/${s.slug}/checkout`)
    .set('Sec-Fetch-Site', 'same-origin')
    .send({ customer, lines: [{ variantId: s.mug, quantity: 2 }] });

async function settled<T>(work: PromiseLike<T>): Promise<T> {
  const result = await work;
  await settleBackgroundTasks();
  return result;
}

async function staffOrder(s: TestShop, customer: { name: string; email?: string }) {
  const res = await settled(
    api(s.owner, 'post', `/orgs/${s.orgId}/orders`)
      .send({ customer, lines: [{ variantId: s.mug, quantity: 1 }] })
      .expect(201),
  );
  return orderSchema.parse(res.body);
}

const move = (s: TestShop, orderId: string, to: OrderStatus) =>
  settled(
    api(s.owner, 'post', `/orgs/${s.orgId}/orders/${orderId}/transitions`)
      .send({ to, reason: to === 'refunded' ? 'Broken' : '' })
      .expect(200),
  );

const events = (s: TestShop) =>
  withTenant(s.orgId, () =>
    EventModel.find({ orgId: s.orgId }).sort({ createdAt: 1, _id: 1 }).lean(),
  );

const dataOf = (event: { data?: unknown } | undefined) => event?.data as OrderEventData;

// ---------------------------------------------------------------------------------------

describe('recording order events', () => {
  it('writes one for each step of an order, as the order was at that moment', async () => {
    const s = await shop();
    const order = await staffOrder(s, ann);
    await move(s, order.id, 'paid');
    await move(s, order.id, 'fulfilled');
    await move(s, order.id, 'refunded');

    const all = await events(s);
    expect(all.map((e) => [e.type, dataOf(e).previousStatus, dataOf(e).order.status])).toEqual([
      ['order.created', null, 'pending'],
      ['order.paid', 'pending', 'paid'],
      ['order.fulfilled', 'paid', 'fulfilled'],
      ['order.refunded', 'fulfilled', 'refunded'],
    ]);
    expect(all[0]?.version).toBe(1);
    expect(dataOf(all[0]).order).toMatchObject({
      id: order.id,
      number: order.number,
      source: 'staff',
      currency: 'USD',
      totalMinor: 1250,
      lines: [{ variantId: s.mug, sku: 'MUG', quantity: 1, unitPriceMinor: 1250 }],
    });
    // Nothing about the customer: an event leaves the shop (webhooks).
    expect(JSON.stringify(all)).not.toContain('Ann');
    expect(JSON.stringify(all)).not.toContain('ann@example.com');
  });

  it('keeps neither the order nor the event when one of them fails', async () => {
    const s = await shop();
    const order = await staffOrder(s, ann);
    const before = await JobModel.countDocuments();

    const broken = vi.spyOn(JobModel, 'create').mockRejectedValue(new Error('no room'));
    try {
      await checkout(s).expect(500);
      await api(s.owner, 'post', `/orgs/${s.orgId}/orders/${order.id}/transitions`)
        .send({ to: 'paid', reason: '' })
        .expect(500);
    } finally {
      broken.mockRestore();
    }

    expect((await events(s)).map((e) => e.type)).toEqual(['order.created']);
    expect(await JobModel.countDocuments()).toBe(before);
    const orders = await withTenant(s.orgId, () => OrderModel.find({ orgId: s.orgId }).lean());
    expect(orders.map((o) => o.status)).toEqual(['pending']);
    const variant = await withTenant(s.orgId, () =>
      VariantModel.findOne({ orgId: s.orgId, _id: s.mug }).lean(),
    );
    expect(variant).toMatchObject({ onHand: 100, reserved: 1 }); // only the first order's
  });

  it('writes no event for a change that is refused', async () => {
    const s = await shop();
    const order = await staffOrder(s, ann);
    await api(s.owner, 'post', `/orgs/${s.orgId}/orders/${order.id}/transitions`)
      .send({ to: 'fulfilled', reason: '' })
      .expect(409);
    expect(await events(s)).toHaveLength(1);
  });
});

describe('emails to the customer', () => {
  it('sends the private link when a checkout order is received', async () => {
    const s = await shop();
    const placed = checkoutResponseSchema.parse((await settled(checkout(s))).body);

    const [message] = mailer.to('ann@example.com');
    expect(mailer.sent).toHaveLength(1);
    expect(message?.subject).toBe(`Order #${String(placed.order.number)} received`);
    expect(message?.text).toContain(
      `${TEST_APP_ORIGIN}/shop/${s.slug}/order#token=${placed.token}`,
    );
    expect(message?.text).toContain('2 × Mug <b>big</b>: $25.00\nTotal: $25.00');
    expect(message?.text).toMatch(/held for you until \d+ \w+ \d{4}, \d\d:\d\d UTC/);
    expect(message?.html).toContain('Mug &lt;b&gt;big&lt;/b&gt;: $25.00<br>Total');
    // The name comes from a public form, so it isn't repeated in our email.
    expect(message?.text).not.toContain('Ann');
    expect(tokenFrom(message)).toBe(placed.token);
  });

  it('stores the link only encrypted, and only until the jobs are done', async () => {
    const s = await shop();
    // Nobody works on the jobs yet.
    const asleep = createApp({
      ...config,
      secretBox,
      jobQueue: { ring: () => Promise.resolve() },
    });
    const placed = checkoutResponseSchema.parse((await settled(checkout(s, asleep))).body);

    const waiting = await JobModel.findOne({ type: 'event.dispatch' }).lean();
    expect(waiting?.secret).toMatch(/^v1\./);
    const everything = JSON.stringify([
      await JobModel.find().lean(),
      await events(s),
      await withTenant(s.orgId, () => OrderModel.find({ orgId: s.orgId }).lean()),
    ]);
    expect(everything).not.toContain(placed.token);

    await config.jobQueue.ring(String(waiting?._id), new Date());
    await settleBackgroundTasks();
    expect(tokenFrom(mailer.sent[0])).toBe(placed.token);
    const jobs = await JobModel.find().lean();
    expect(jobs.map((job) => [job.type, job.status, job.secret]).sort()).toEqual([
      ['email.send', 'done', null],
      ['event.dispatch', 'done', null],
    ]);
    expect(JSON.stringify(log.lines)).not.toContain(placed.token);
  });

  it('erases the link when the email is refused for good, too', async () => {
    const s = await shop();
    const refusing = createApp({
      ...config,
      secretBox,
      jobQueue: inlineJobs({
        secretBox,
        mailer: {
          send: async () => {
            const { MailError } = await import('../src/modules/mail/mailer.ts');
            throw new MailError('You can only send testing emails to your own address', 403);
          },
        },
      }),
    });
    await settled(checkout(s, refusing).expect(201));
    const job = await JobModel.findOne({ type: 'email.send' }).lean();
    expect(job).toMatchObject({ status: 'dead', attempt: 1, secret: null });
  });

  it('follows the order: paid, refunded; cancelled', async () => {
    const s = await shop('Kettles & Co');
    const first = await staffOrder(s, ann);
    await move(s, first.id, 'paid');
    await move(s, first.id, 'refunded');
    const second = await staffOrder(s, ann);
    await move(s, second.id, 'cancelled');

    expect(mailer.to('ann@example.com').map((m) => m.subject)).toEqual([
      `Order #${String(first.number)} received`,
      `Order #${String(first.number)} paid`,
      `Order #${String(first.number)} refunded`,
      `Order #${String(second.number)} received`,
      `Order #${String(second.number)} cancelled`,
    ]);
    const refunded = mailer.sent[2];
    expect(refunded?.text).toContain('Kettles & Co has refunded $12.50');
    expect(refunded?.html).toContain('Kettles &amp; Co');
    // Staff orders have no private link.
    expect(mailer.sent.map((m) => m.text).join()).not.toContain('#token=');
  });

  it('sends nothing for an order without an email address', async () => {
    const s = await shop();
    const order = await staffOrder(s, { name: 'Phone customer' });
    await move(s, order.id, 'paid');
    expect(mailer.sent).toEqual([]);
    expect(await events(s)).toHaveLength(2);
    expect(await JobModel.countDocuments({ type: 'email.send' })).toBe(0);
  });

  it('only says "cancelled" when the payment page could not be opened', async () => {
    const s = await shop();
    const down = vi
      .spyOn(provider, 'createCheckout')
      .mockRejectedValue(new PaymentProviderError('unavailable', 'down'));
    // Jobs run only after the request, as they would if the queue were a little slow.
    const rung: [string, Date][] = [];
    const slow = createApp({
      ...config,
      secretBox,
      paymentProvider: provider,
      jobQueue: {
        ring: (id, runAt) => {
          rung.push([id, runAt]);
          return Promise.resolve();
        },
      },
    });
    try {
      await settled(checkout(s, slow).expect(502));
    } finally {
      down.mockRestore();
    }
    for (const job of rung) await config.jobQueue.ring(...job);
    await settleBackgroundTasks();
    expect(mailer.sent.map((m) => m.subject)).toEqual([expect.stringMatching(/cancelled$/)]);
  });

  it('still sends the email, without the link, when there is no key', async () => {
    const s = await shop();
    const keyless = createApp({ ...config, jobQueue: inlineJobs({ mailer }) });
    await settled(checkout(s, keyless).expect(201));
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]?.text).not.toContain('#token=');

    // The key was there when the order was placed, and is gone when the email goes out.
    mailer.clear();
    const lostKey = createApp({
      ...config,
      secretBox,
      jobQueue: inlineJobs({ mailer, logger: log.logger }),
    });
    await settled(checkout(s, lostKey).expect(201));
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]?.text).not.toContain('#token=');
    expect(JSON.stringify(log.lines)).toContain('goes out without its link');
  });

  it('limits order emails to one address, apart from account emails', async () => {
    const s = await shop();
    const rateLimitStore = createMemoryRateLimitStore();
    const limited = createApp({
      ...config,
      secretBox,
      jobQueue: inlineJobs({ mailer, secretBox, rateLimitStore }),
    });
    for (let i = 0; i < ORDER_EMAILS_PER_RECIPIENT_PER_HOUR + 2; i += 1) {
      const placed = await settled(checkout(s, limited, { ...ann, email: 'victim@example.com' }));
      expect(placed.status).toBe(201);
      // Out of the way of the limit on unpaid orders.
      await withTenant(s.orgId, () => OrderModel.deleteMany({ orgId: s.orgId }));
    }
    expect(mailer.to('victim@example.com')).toHaveLength(ORDER_EMAILS_PER_RECIPIENT_PER_HOUR);

    // Their password reset still arrives.
    await UserModel.create({ email: 'victim@example.com', name: 'V', passwordHash: 'x' });
    await settled(
      request(limited)
        .post('/api/auth/forgot-password')
        .set('Sec-Fetch-Site', 'same-origin')
        .send({ email: 'victim@example.com' })
        .expect(202),
    );
    expect(mailer.sent.at(-1)?.subject).toBe('Reset your Stockroom password');
  });
});

describe('the dispatch job', () => {
  /** Remembers the rings instead of waking anyone. */
  const rings: string[] = [];
  const queue: JobQueue = {
    ring(jobId) {
      rings.push(jobId);
      return Promise.resolve();
    },
  };
  const runner = createJobRunner({
    queue,
    logger: log.logger,
    handlers: createJobHandlers({
      queue,
      mailer,
      appOrigin: TEST_APP_ORIGIN,
      rateLimitStore: unlimitedRateLimitStore,
      secretBox,
      webhookSender: createWebhookSender(),
      storage: null,
    }),
  });

  it('creates each follow-up once, however often it runs', async () => {
    const s = await shop();
    const asleep = createApp({ ...config, secretBox, jobQueue: queue });
    await settled(checkout(s, asleep).expect(201));
    const dispatch = await JobModel.findOne({ type: 'event.dispatch' });
    if (dispatch === null) throw new Error('No dispatch job');

    rings.length = 0;
    expect(await settled(runner.run(dispatch._id.toString()))).toBe('done');
    const email = await JobModel.findOne({ type: 'email.send' }).lean();
    const [event] = await events(s);
    expect(email?.key).toBe(`email:${String(event?._id)}`);

    // As if the worker had died after creating the follow-up, before saying so.
    await JobModel.updateOne({ _id: dispatch._id }, { $set: { status: 'pending' } });
    expect(await settled(runner.run(dispatch._id.toString()))).toBe('done');
    expect(await JobModel.countDocuments({ type: 'email.send' })).toBe(1);
    // It rings again: the first ring may have been lost with the worker.
    expect(rings).toEqual([String(email?._id), String(email?._id)]);
  });

  it('gives up on an event that is gone, or a payload it does not know', async () => {
    const orgId = new Types.ObjectId();
    const gone = { orgId: orgId.toString(), eventId: new Types.ObjectId().toString() };
    for (const payload of [gone, { something: 'else' }]) {
      const job = await JobModel.create({
        type: 'event.dispatch',
        orgId,
        payload,
        runAt: new Date(),
      });
      expect(await runner.run(job._id.toString())).toBe('dead');
    }
  });
});

describe('paying online', () => {
  it('tells the customer once the payment has arrived', async () => {
    const s = await shop();
    const placed = checkoutResponseSchema.parse(
      (await settled(checkout(s, payingApp).expect(201))).body,
    );
    const order = await withTenant(s.orgId, () => OrderModel.findOne({ orgId: s.orgId }).lean());
    await settled(
      request(payingApp)
        .post(`/api/shop/${s.slug}/payments/simulated/${order?.payment?.sessionId ?? ''}/pay`)
        .set('Sec-Fetch-Site', 'same-origin')
        .send({})
        .expect(200),
    );
    expect(mailer.sent.map((m) => m.subject)).toEqual([
      `Order #${String(placed.order.number)} received`,
      `Order #${String(placed.order.number)} paid`,
    ]);
  });
});

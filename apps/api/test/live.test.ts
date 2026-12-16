// Live updates over real HTTP (ADR 0025): what a stream says, to whom, and every way it
// ends. The timings are shortened; the rules are the real ones.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  liveMessageSchema,
  MAX_LIVE_STREAMS,
  orderSchema,
  productSchema,
  type LiveMessage,
} from '@stockroom/shared';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import { Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { connectMongo, disconnectMongo } from '../src/db/mongo.ts';
import { unscoped, withTenant } from '../src/lib/tenant-context.ts';
import { SessionModel } from '../src/modules/auth/session.model.ts';
import { ProductModel } from '../src/modules/catalogue/product.model.ts';
import { VariantModel } from '../src/modules/catalogue/variant.model.ts';
import { EventModel } from '../src/modules/events/event.model.ts';
import { LiveStreamModel } from '../src/modules/live/live-stream.model.ts';
import {
  createLiveUpdates,
  liveUpdatesFromSetting,
  LIVE_TIMINGS,
  type LiveTimings,
  type LiveUpdates,
} from '../src/modules/live/live-updates.ts';
import { CounterModel } from '../src/modules/orders/counter.model.ts';
import { OrderModel } from '../src/modules/orders/order.model.ts';
import { MembershipModel } from '../src/modules/orgs/membership.model.ts';
import { OrganisationModel } from '../src/modules/orgs/organisation.model.ts';
import { UserModel } from '../src/modules/users/user.model.ts';
import { testAppConfig } from './helpers/app-config.ts';
import { captureLogger } from './helpers/capture-logger.ts';
import { startMongoReplicaSet } from './helpers/mongo.ts';
import { codeOf, orgFixtures, type TestUser } from './helpers/org-fixtures.ts';

const base = { ...testAppConfig, logger: captureLogger().logger, readinessChecks: [] };
// Users and orders are made through an app of their own; the streams run on servers below.
const { user, api, createOrg, addMember } = orgFixtures(createApp(base));

let replSet: MongoMemoryReplSet;
const closers: (() => void)[] = [];

beforeAll(async () => {
  replSet = await startMongoReplicaSet();
  await connectMongo(replSet.getUri('stockroom_live_test'), captureLogger().logger);
  for (const m of [UserModel, SessionModel, OrganisationModel, MembershipModel]) {
    await m.syncIndexes();
  }
  for (const m of [ProductModel, VariantModel, OrderModel, CounterModel, EventModel]) {
    await m.syncIndexes();
  }
  await LiveStreamModel.syncIndexes();
});

afterAll(async () => {
  await disconnectMongo();
  await replSet.stop();
});

beforeEach(async () => {
  for (const m of [UserModel, SessionModel, OrganisationModel, MembershipModel]) {
    await (m as typeof UserModel).deleteMany({});
  }
  await LiveStreamModel.deleteMany({});
  await unscoped('test clean-up across shops', async () => {
    await EventModel.deleteMany({});
  });
});

afterEach(() => {
  for (const close of closers.splice(0)) close();
});

/** A server whose streams read every 30 ms. */
async function serve(
  timings: Partial<LiveTimings> = {},
  live: LiveUpdates | null = createLiveUpdates({ readMs: 30, ...timings }),
): Promise<{ url: string; server: Server }> {
  const server = createServer(createApp({ ...base, liveUpdates: live }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => {
    live?.close();
    server.closeAllConnections();
    server.close();
  });
  return { server, url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}` };
}

interface Stream {
  response: Response;
  messages: LiveMessage[];
  text: () => string;
  /** The orders it spoke of, without repeats. */
  orders: () => string[];
  /** Resolves when the server has ended it. */
  ended: Promise<void>;
  leave: () => void;
}

async function listen(url: string, as: TestUser, orgId: string, query = ''): Promise<Stream> {
  const abort = new AbortController();
  closers.push(() => {
    abort.abort();
  });
  const response = await fetch(`${url}/api/orgs/${orgId}/stream${query}`, {
    headers: { Cookie: as.cookie },
    signal: abort.signal,
  });
  const messages: LiveMessage[] = [];
  let text = '';
  const read = async () => {
    const decoder = new TextDecoder();
    for await (const chunk of response.body ?? []) {
      text += decoder.decode(chunk as Uint8Array, { stream: true });
      const complete = text.split('\n\n').slice(0, -1);
      messages.length = 0;
      for (const block of complete) {
        if (block.startsWith('data: ')) {
          messages.push(liveMessageSchema.parse(JSON.parse(block.slice('data: '.length))));
        }
      }
    }
  };
  const ended = read().catch(() => undefined);
  return {
    response,
    messages,
    text: () => text,
    orders: () => [
      ...new Set(messages.flatMap((m) => ('orderId' in m ? [`${m.type} ${m.orderId}`] : []))),
    ],
    ended,
    leave: () => {
      abort.abort();
    },
  };
}

async function opened(stream: Stream): Promise<string> {
  await vi.waitFor(() => {
    expect(stream.messages[0]?.type).toBe('open');
  });
  const [first] = stream.messages;
  return first?.type === 'open' ? first.streamId : '';
}

interface Shop {
  owner: TestUser;
  orgId: string;
  variantId: string;
}
let shops = 0;

async function shop(): Promise<Shop> {
  shops += 1;
  const owner = await user(`Live${String(shops)}`);
  const orgId = await createOrg(owner, `Live shop ${String(shops)}`);
  const res = await api(owner, 'post', `/orgs/${orgId}/products`)
    .send({ name: 'Mug', status: 'active', variant: { sku: 'MUG', priceMinor: 1500, onHand: 50 } })
    .expect(201);
  return { owner, orgId, variantId: productSchema.parse(res.body).variants[0]?.id ?? '' };
}

async function order(s: Shop): Promise<string> {
  const res = await api(s.owner, 'post', `/orgs/${s.orgId}/orders`)
    .send({ customer: { name: 'Ann' }, lines: [{ variantId: s.variantId, quantity: 1 }] })
    .expect(201);
  return orderSchema.parse(res.body).id;
}

describe('what a stream says', () => {
  it('tells every member about new and changed orders, and nothing more than their ids', async () => {
    const s = await shop();
    const staff = await user('Staff');
    await addMember(s.orgId, staff, 'staff');
    const { url } = await serve();
    const stream = await listen(url, staff, s.orgId);
    expect(stream.response.status).toBe(200);
    expect(stream.response.headers.get('content-type')).toContain('text/event-stream');
    expect(stream.response.headers.get('cache-control')).toBe('no-store');
    await opened(stream);

    const id = await order(s);
    await api(s.owner, 'post', `/orgs/${s.orgId}/orders/${id}/transitions`)
      .send({ to: 'paid' })
      .expect(200);
    await vi.waitFor(() => {
      expect(stream.orders()).toEqual([`order.created ${id}`, `order.paid ${id}`]);
    });
    expect(stream.text()).not.toContain('Ann');
    expect(stream.text()).not.toContain('1500');
  });

  it("never speaks of another shop's orders", async () => {
    const mine = await shop();
    const other = await shop();
    const { url } = await serve();
    const stream = await listen(url, mine.owner, mine.orgId);
    await opened(stream);
    await order(other);
    const id = await order(mine);
    await vi.waitFor(() => {
      expect(stream.orders()).toEqual([`order.created ${id}`]);
    });
  });

  it('says each event once, also one that becomes visible after a newer one', async () => {
    const s = await shop();
    const { url } = await serve();
    const stream = await listen(url, s.owner, s.orgId);
    await opened(stream);
    const newer = await order(s);
    await vi.waitFor(() => {
      expect(stream.orders()).toEqual([`order.created ${newer}`]);
    });
    // A slow transaction: its event's id is five seconds older than what was already sent.
    const slow = new Types.ObjectId().toString();
    const orgId = new Types.ObjectId(s.orgId);
    await withTenant(orgId, () =>
      EventModel.create({
        _id: olderId(5_000),
        orgId,
        type: 'order.created',
        version: 1,
        data: { order: { id: slow } },
        createdAt: new Date(),
      }),
    );
    await vi.waitFor(() => {
      expect(stream.orders()).toContain(`order.created ${slow}`);
    });
    await new Promise((resolve) => setTimeout(resolve, 150)); // several more reads
    expect(stream.messages.filter((m) => 'orderId' in m)).toHaveLength(2);
  });

  it('shows a sign of life when nothing happens', async () => {
    const s = await shop();
    const { url } = await serve({ heartbeatMs: 60 });
    const stream = await listen(url, s.owner, s.orgId);
    await vi.waitFor(() => {
      expect(stream.text()).toContain(': still here\n\n');
    });
  });
});

describe('how a stream ends', () => {
  it('ends when its time is up, and the next one misses nothing', async () => {
    const s = await shop();
    const { url } = await serve({ lifetimeMs: 100, overlapMs: 0 });
    const first = await listen(url, s.owner, s.orgId);
    await first.ended;
    const end = first.messages.at(-1);
    expect(end).toMatchObject({ type: 'end', reason: 'renew' });
    // The record goes a moment after the answer ends.
    await vi.waitFor(async () => {
      expect(await LiveStreamModel.countDocuments({})).toBe(0);
    });

    // Between the two streams.
    const id = await order(s);
    const since = end?.type === 'end' ? end.since : 0;
    const second = await listen(url, s.owner, s.orgId, `?since=${String(since)}`);
    await vi.waitFor(() => {
      expect(second.orders()).toEqual([`order.created ${id}`]);
    });
  });

  it('reaches back at most five minutes, whatever it is asked', async () => {
    const s = await shop();
    const orgId = new Types.ObjectId(s.orgId);
    const at = async (age: number) => {
      const id = new Types.ObjectId().toString();
      await withTenant(orgId, () =>
        EventModel.create({
          _id: olderId(age),
          orgId,
          type: 'order.created',
          version: 1,
          data: { order: { id } },
          createdAt: new Date(),
        }),
      );
      return id;
    };
    await at(10 * 60_000);
    const recent = await at(4 * 60_000);
    const { url } = await serve();
    const stream = await listen(url, s.owner, s.orgId, '?since=0');
    await vi.waitFor(() => {
      expect(stream.orders()).toEqual([`order.created ${recent}`]);
    });
  });

  it('ends when the browser says goodbye, which is all the API hears behind a rewrite', async () => {
    const s = await shop();
    const { url } = await serve();
    const stream = await listen(url, s.owner, s.orgId);
    const streamId = await opened(stream);
    await api(s.owner, 'delete', `/orgs/${s.orgId}/stream/${streamId}`).expect(204);
    await stream.ended;
    expect(stream.messages.at(-1)).toMatchObject({ type: 'end', reason: 'replaced' });
    // Saying it again, or with something that isn't an id, is harmless.
    await api(s.owner, 'delete', `/orgs/${s.orgId}/stream/${streamId}`).expect(204);
    await api(s.owner, 'delete', `/orgs/${s.orgId}/stream/nonsense`).expect(204);
  });

  it("can't be ended by a colleague", async () => {
    const s = await shop();
    const colleague = await user('Colleague');
    await addMember(s.orgId, colleague, 'admin');
    const { url } = await serve();
    const stream = await listen(url, s.owner, s.orgId);
    const streamId = await opened(stream);
    await api(colleague, 'delete', `/orgs/${s.orgId}/stream/${streamId}`).expect(204);
    expect(await LiveStreamModel.countDocuments({ _id: streamId })).toBe(1);
    const id = await order(s);
    await vi.waitFor(() => {
      expect(stream.orders()).toEqual([`order.created ${id}`]);
    });
  });

  it('stops working when the connection is seen to close', async () => {
    const s = await shop();
    const { url } = await serve();
    const stream = await listen(url, s.owner, s.orgId);
    await opened(stream);
    stream.leave();
    await vi.waitFor(async () => {
      expect(await LiveStreamModel.countDocuments({})).toBe(0);
    });
  });

  it('keeps the newest streams of one person and ends the oldest', async () => {
    const s = await shop();
    const { url } = await serve();
    const streams: Stream[] = [];
    for (let i = 0; i < MAX_LIVE_STREAMS + 1; i += 1) {
      const stream = await listen(url, s.owner, s.orgId);
      await opened(stream);
      streams.push(stream);
    }
    await streams[0]?.ended;
    expect(streams[0]?.messages.at(-1)).toMatchObject({ type: 'end', reason: 'replaced' });
    for (const kept of streams.slice(1)) expect(kept.messages).toHaveLength(1);
    expect(await LiveStreamModel.countDocuments({})).toBe(MAX_LIVE_STREAMS);
  });

  it('ends at once when the server stops, and asks the browser to connect again', async () => {
    const s = await shop();
    const live = createLiveUpdates({ readMs: 60_000 });
    const { url } = await serve({}, live);
    const stream = await listen(url, s.owner, s.orgId);
    await opened(stream);
    live.close();
    await stream.ended;
    expect(stream.messages.at(-1)).toMatchObject({ type: 'end', reason: 'renew' });
  });

  it('stops without an end when the database fails', async () => {
    const s = await shop();
    const { url } = await serve();
    const stream = await listen(url, s.owner, s.orgId);
    await opened(stream);
    const find = vi.spyOn(EventModel, 'find').mockImplementation(() => {
      throw new Error('connection lost');
    });
    try {
      await stream.ended;
      expect(stream.messages.at(-1)?.type).toBe('open');
    } finally {
      find.mockRestore();
    }
  });
});

describe('who may open one', () => {
  it('needs a signed-in member', async () => {
    const s = await shop();
    const outsider = await user('Outsider');
    expect(codeOf(await api(undefined, 'get', `/orgs/${s.orgId}/stream`).expect(401))).toBe(
      'UNAUTHENTICATED',
    );
    await api(outsider, 'get', `/orgs/${s.orgId}/stream`).expect(404);
    expect(await LiveStreamModel.countDocuments({})).toBe(0);
  });

  it('cuts off a removed member when the stream is renewed', async () => {
    const s = await shop();
    const staff = await user('Leaver');
    await addMember(s.orgId, staff, 'staff');
    const { url } = await serve({ lifetimeMs: 150 });
    const stream = await listen(url, staff, s.orgId);
    await opened(stream);
    await api(s.owner, 'delete', `/orgs/${s.orgId}/members/${staff.id}`).expect(204);
    await stream.ended;
    await api(staff, 'get', `/orgs/${s.orgId}/stream`).expect(404);
  });

  it('refuses a session that was signed out, though its access token is still valid', async () => {
    const s = await shop();
    await SessionModel.updateMany({ userId: s.owner.id }, { revokedAt: new Date() });
    await api(s.owner, 'get', `/orgs/${s.orgId}/orders`).expect(200);
    await api(s.owner, 'get', `/orgs/${s.orgId}/stream`).expect(401);
  });

  it('answers 204 when live updates are turned off', async () => {
    const s = await shop();
    const { url } = await serve({}, null);
    const stream = await listen(url, s.owner, s.orgId);
    expect(stream.response.status).toBe(204);
    expect(await LiveStreamModel.countDocuments({})).toBe(0);
  });
});

it('is off, with an error in the log, when the setting makes no sense', () => {
  const { logger, lines } = captureLogger();
  expect(liveUpdatesFromSetting('on', logger)).not.toBeNull();
  expect(liveUpdatesFromSetting('off', logger)).toBeNull();
  expect(lines).toHaveLength(0);
  expect(liveUpdatesFromSetting('misconfigured', logger)).toBeNull();
  expect(JSON.stringify(lines)).toContain('LIVE_UPDATES');
});

it("stays under Vercel's documented 120 seconds for a rewrite to another project", () => {
  expect(LIVE_TIMINGS.lifetimeMs + LIVE_TIMINGS.readMs).toBeLessThan(120_000);
});

/** A new id that says it was made `ageMs` ago. */
function olderId(ageMs: number): Types.ObjectId {
  const time = Math.floor((Date.now() - ageMs) / 1000)
    .toString(16)
    .padStart(8, '0');
  return new Types.ObjectId(time + new Types.ObjectId().toString().slice(8));
}

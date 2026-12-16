// The browser's side of live updates (ADR 0025): following a stream through everything
// that can happen to it, sharing it between tabs, and noticing that nobody is looking.
import type { LiveMessage } from '@stockroom/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FIRST_RETRY_MS,
  followLiveOrders,
  OFF_RETRY_MS,
  POLL_MS,
  readMessages,
  SILENCE_MS,
  type LiveListener,
  type LiveStatus,
  type LiveTransport,
} from './live-stream.ts';
import { joinLiveOrders, type TabChannel, type TabDependencies } from './live-tabs.ts';
import { IDLE_MS, watchPresence, type Presence } from './presence.ts';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** Lets everything that is ready run, without moving the clock. */
const settle = () => vi.advanceTimersByTimeAsync(0);

function listener() {
  const heard = { statuses: [] as LiveStatus[], orders: [] as string[], refreshes: 0 };
  const callbacks: LiveListener = {
    onStatus: (status) => heard.statuses.push(status),
    onOrder: (orderId) => heard.orders.push(orderId),
    onRefresh: () => {
      heard.refreshes += 1;
    },
  };
  return { heard, callbacks };
}

/** An API whose streams the test writes to. */
function fakeApi() {
  const streams: {
    since: number | undefined;
    say: (message: LiveMessage) => void;
    raw: (text: string) => void;
    breakOff: () => void;
  }[] = [];
  const left: string[] = [];
  let answer: (() => Response) | undefined;
  const transport: LiveTransport = {
    open: (since, signal) => {
      if (answer !== undefined) {
        const response = answer();
        return response.ok ? Promise.resolve(response) : Promise.reject(new Error('refused'));
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const raw = (text: string) => {
            controller.enqueue(new TextEncoder().encode(text));
          };
          signal.addEventListener('abort', () => {
            controller.error(new DOMException('Aborted', 'AbortError'));
          });
          streams.push({
            since,
            raw,
            say: (message) => {
              raw(`data: ${JSON.stringify(message)}\n\n`);
            },
            breakOff: () => {
              controller.error(new TypeError('network error'));
            },
          });
        },
      });
      return Promise.resolve(new Response(body));
    },
    leave: (streamId) => left.push(streamId),
  };
  return {
    transport,
    streams,
    left,
    answerWith: (next: (() => Response) | undefined) => {
      answer = next;
    },
  };
}

function follow() {
  const api = fakeApi();
  const { heard, callbacks } = listener();
  const stop = new AbortController();
  const done = followLiveOrders(api.transport, callbacks, stop.signal);
  return { ...api, heard, stop, done };
}

describe('readMessages', () => {
  it('copes with messages split and joined in any way, and skips signs of life', async () => {
    const text =
      'data: {"type":"open","streamId":"s1"}\n\n: still here\n\ndata: {"type":"order.paid","orderId":"o1"}\n\n';
    for (const size of [1, 7, text.length]) {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < text.length; i += size) {
            controller.enqueue(new TextEncoder().encode(text.slice(i, i + size)));
          }
          controller.close();
        },
      });
      const messages: LiveMessage[] = [];
      for await (const message of readMessages(body)) messages.push(message);
      expect(messages).toEqual([
        { type: 'open', streamId: 's1' },
        { type: 'order.paid', orderId: 'o1' },
      ]);
    }
  });
});

describe('following a stream', () => {
  it('goes live, loads what it may have missed, and passes changes on', async () => {
    const { streams, heard, stop, done, left } = follow();
    await settle();
    expect(heard.statuses).toEqual(['connecting']);
    streams[0]?.say({ type: 'open', streamId: 's1' });
    streams[0]?.say({ type: 'order.created', orderId: 'o1' });
    await settle();
    expect(heard).toEqual({ statuses: ['connecting', 'live'], orders: ['o1'], refreshes: 1 });

    stop.abort();
    await done;
    expect(left).toEqual(['s1']); // the API can't see us go
  });

  it('renews without a word, from where the last one ended', async () => {
    const { streams, heard, left } = follow();
    await settle();
    streams[0]?.say({ type: 'open', streamId: 's1' });
    streams[0]?.say({ type: 'end', reason: 'renew', since: 1234 });
    await settle();
    expect(streams[1]?.since).toBe(1234);
    streams[1]?.say({ type: 'open', streamId: 's2' });
    await settle();
    expect(heard.statuses.filter((s) => s !== 'live')).toEqual(['connecting']);
    expect(heard.refreshes).toBe(1); // only for the first
    expect(left).toEqual([]); // the API ended that one itself
  });

  it('tries again after a second, then asks every 30 seconds until it works again', async () => {
    const { streams, heard, answerWith } = follow();
    await settle();
    streams[0]?.say({ type: 'open', streamId: 's1' });
    await settle();
    answerWith(() => new Response(null, { status: 503 }));
    streams[0]?.breakOff();
    await settle();
    expect(heard.statuses.at(-1)).toBe('live'); // a hiccup isn't worth showing yet
    await vi.advanceTimersByTimeAsync(FIRST_RETRY_MS);
    expect(heard.statuses.at(-1)).toBe('polling');
    const before = heard.refreshes;
    await vi.advanceTimersByTimeAsync(3 * POLL_MS);
    expect(heard.refreshes).toBe(before + 3);

    answerWith(undefined);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    streams.at(-1)?.say({ type: 'open', streamId: 's2' });
    await settle();
    expect(heard.statuses.at(-1)).toBe('live');
  });

  it("doesn't hammer an API whose streams break as soon as they open", async () => {
    const { streams } = follow();
    for (let second = 0; second < 120; second += 1) {
      const current = streams.at(-1);
      if (current !== undefined) {
        try {
          current.say({ type: 'open', streamId: 's' });
          current.breakOff();
        } catch {
          // already broken off; waiting for the next attempt
        }
      }
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(streams.length).toBeLessThanOrEqual(6);
  });

  it('gives up on a line that has gone silent', async () => {
    const { streams, left } = follow();
    await settle();
    streams[0]?.say({ type: 'open', streamId: 's1' });
    await vi.advanceTimersByTimeAsync(SILENCE_MS - 1_000);
    streams[0]?.raw(': still here\n\n');
    await vi.advanceTimersByTimeAsync(SILENCE_MS - 1_000);
    expect(streams).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000 + FIRST_RETRY_MS);
    expect(streams).toHaveLength(2);
    expect(left).toEqual(['s1']);
  });

  it('asks every 30 seconds when live updates are off, and looks again after five minutes', async () => {
    const opens = vi.fn(() => new Response(null, { status: 204 }));
    const api = fakeApi();
    api.answerWith(opens);
    const { heard, callbacks } = listener();
    void followLiveOrders(api.transport, callbacks, new AbortController().signal);
    await settle();
    expect(heard.statuses).toEqual(['connecting', 'polling']);
    await vi.advanceTimersByTimeAsync(OFF_RETRY_MS - 1);
    expect(opens).toHaveBeenCalledTimes(1);
    expect(heard.refreshes).toBe(OFF_RETRY_MS / POLL_MS - 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(opens).toHaveBeenCalledTimes(2);
  });

  it("doesn't fight a newer stream of the same person for its place", async () => {
    const { streams, heard } = follow();
    await settle();
    streams[0]?.say({ type: 'open', streamId: 's1' });
    streams[0]?.say({ type: 'end', reason: 'replaced', since: 1 });
    await vi.advanceTimersByTimeAsync(20 * POLL_MS);
    expect(streams).toHaveLength(1);
    expect(heard.statuses.at(-1)).toBe('polling');
    expect(heard.refreshes).toBe(21);
  });
});

/** The locks and channels of one browser. */
function fakeBrowser(): TabDependencies {
  const channels = new Set<TabChannel & { name: string }>();
  const queues = new Map<string, Promise<unknown>>();
  return {
    locks: {
      request: ((name: string, { signal }: LockOptions, run: () => Promise<void>) => {
        const before = queues.get(name) ?? Promise.resolve();
        const mine = before.then(() => {
          if (signal?.aborted === true) throw new DOMException('Aborted', 'AbortError');
          return run();
        });
        queues.set(
          name,
          mine.catch(() => undefined),
        );
        return mine;
      }) as unknown as LockManager['request'],
    },
    openChannel: (name) => {
      const channel: TabChannel & { name: string } = {
        name,
        onmessage: null,
        postMessage: (data) => {
          for (const other of channels) {
            if (other !== channel && other.name === name) {
              queueMicrotask(() => other.onmessage?.({ data } as MessageEvent<typeof data>));
            }
          }
        },
        close: () => channels.delete(channel),
      };
      channels.add(channel);
      return channel;
    },
  };
}

describe('sharing one stream between tabs', () => {
  function tab(browser: TabDependencies | undefined, transport: LiveTransport, name = 'u:org') {
    const { heard, callbacks } = listener();
    const leave = joinLiveOrders({
      name,
      listener: callbacks,
      tabs: browser,
      follow: (toAll, signal) => followLiveOrders(transport, toAll, signal),
    });
    return { heard, leave };
  }

  it('connects once, and tells every tab', async () => {
    const { transport, streams } = fakeApi();
    const browser = fakeBrowser();
    const a = tab(browser, transport);
    await settle();
    streams[0]?.say({ type: 'open', streamId: 's1' });
    await settle();
    const b = tab(browser, transport); // opened later: learns how things stand
    await settle();
    expect(b.heard).toEqual({ statuses: ['connecting', 'live'], orders: [], refreshes: 1 });
    streams[0]?.say({ type: 'order.paid', orderId: 'o1' });
    await settle();
    expect(streams).toHaveLength(1);
    expect(a.heard.orders).toEqual(['o1']);
    expect(b.heard.orders).toEqual(['o1']);
  });

  it('hands over when the connected tab goes', async () => {
    const { transport, streams, left } = fakeApi();
    const browser = fakeBrowser();
    const a = tab(browser, transport);
    await settle();
    streams[0]?.say({ type: 'open', streamId: 's1' });
    const b = tab(browser, transport);
    const c = tab(browser, transport);
    await settle();
    b.leave(); // was still waiting: simply skipped
    a.leave();
    await settle();
    expect(left).toEqual(['s1']);
    expect(streams).toHaveLength(2);
    streams[1]?.say({ type: 'open', streamId: 's2' });
    streams[1]?.say({ type: 'order.paid', orderId: 'o2' });
    await settle();
    expect(c.heard.orders).toEqual(['o2']);
    expect(c.heard.statuses.at(-1)).toBe('live');
    expect(a.heard.orders).toEqual([]);
    expect(b.heard.orders).toEqual([]);
  });

  it('keeps shops and people apart', async () => {
    const { transport, streams } = fakeApi();
    const browser = fakeBrowser();
    tab(browser, transport, 'u:org1');
    const other = tab(browser, transport, 'u:org2');
    await settle();
    expect(streams).toHaveLength(2);
    streams[0]?.say({ type: 'order.paid', orderId: 'o1' });
    await settle();
    expect(other.heard.orders).toEqual([]);
  });

  it('works alone in a browser without locks or channels', async () => {
    const { transport, streams, left } = fakeApi();
    const a = tab(undefined, transport);
    await settle();
    streams[0]?.say({ type: 'open', streamId: 's1' });
    streams[0]?.say({ type: 'order.paid', orderId: 'o1' });
    await settle();
    expect(a.heard.orders).toEqual(['o1']);
    a.leave();
    await settle();
    expect(left).toEqual(['s1']);
  });
});

describe('watchPresence', () => {
  function page() {
    const target = new EventTarget() as EventTarget & { visibilityState: DocumentVisibilityState };
    target.visibilityState = 'visible';
    const seen: Presence[] = [];
    const stop = watchPresence(target, (presence) => seen.push(presence));
    const show = (state: DocumentVisibilityState) => {
      target.visibilityState = state;
      target.dispatchEvent(new Event('visibilitychange'));
    };
    return { target, seen, stop, show };
  }

  it('turns idle after ten minutes without input, and back on any input', async () => {
    const { target, seen } = page();
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    target.dispatchEvent(new Event('keydown'));
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    expect(seen).toEqual(['here']);
    await vi.advanceTimersByTimeAsync(1);
    expect(seen).toEqual(['here', 'idle']);
    target.dispatchEvent(new Event('pointermove'));
    expect(seen).toEqual(['here', 'idle', 'here']);
  });

  it('follows the tab being hidden and shown', async () => {
    const { target, seen, show } = page();
    show('hidden');
    target.dispatchEvent(new Event('pointermove')); // not a sign that anyone is looking
    await vi.advanceTimersByTimeAsync(2 * IDLE_MS);
    show('visible');
    expect(seen).toEqual(['here', 'hidden', 'here']);
  });

  it('stops for good', async () => {
    const { target, seen, stop, show } = page();
    stop();
    show('hidden');
    target.dispatchEvent(new Event('keydown'));
    await vi.advanceTimersByTimeAsync(IDLE_MS);
    expect(seen).toEqual(['here']);
  });
});

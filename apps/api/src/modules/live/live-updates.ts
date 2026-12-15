// One live stream: tells one dashboard which orders of one shop changed (ADR 0025).
import { setTimeout as sleep } from 'node:timers/promises';
import type { FeatureStatus, LiveMessage, OrderEventType } from '@stockroom/shared';
import type { Response } from 'express';
import type { Logger } from 'pino';
import { Types } from 'mongoose';
import { EventModel } from '../events/event.model.ts';
import { LiveStreamModel, registerStream } from './live-stream.model.ts';

export interface LiveTimings {
  /** Time between two reads of the shop's events: the longest an update waits. */
  readMs: number;
  /**
   * How far each read reaches back behind the one before. An event gets its id when its
   * transaction starts but is visible only once that commits, so an older id can appear
   * after a newer one.
   */
  overlapMs: number;
  /** A sign of life this often, so the browser can tell a quiet shop from a dead line. */
  heartbeatMs: number;
  /**
   * Then the browser connects again, and is checked again. Under the 120 seconds that Vercel
   * documents for a rewrite to another project, and short because a browser that vanishes
   * without saying so leaves its stream running until here.
   */
  lifetimeMs: number;
}

export const LIVE_TIMINGS: LiveTimings = {
  readMs: 2_000,
  overlapMs: 10_000,
  heartbeatMs: 20_000,
  lifetimeMs: 110_000,
};

/** The longest gap a new stream catches up on. After a longer one, the page reloads its data. */
const MAX_CATCH_UP_MS = 5 * 60_000;

export interface LiveUpdates {
  timings: LiveTimings;
  /** Aborted when the server stops, so open streams don't hold it up. */
  closing: AbortSignal;
  close: () => void;
}

export function createLiveUpdates(timings: Partial<LiveTimings> = {}): LiveUpdates {
  const closing = new AbortController();
  return {
    timings: { ...LIVE_TIMINGS, ...timings },
    closing: closing.signal,
    close: () => {
      closing.abort();
    },
  };
}

/** From LIVE_UPDATES; null when off. A value we can't read is logged, and counts as off. */
export function liveUpdatesFromSetting(setting: FeatureStatus, logger: Logger): LiveUpdates | null {
  if (setting === 'misconfigured') {
    logger.error('LIVE_UPDATES must be "on" or "off"; live updates are off');
  }
  return setting === 'on' ? createLiveUpdates() : null;
}

/** Streams until the time is up, the browser leaves, or its record is deleted. */
export async function streamOrderEvents({
  orgId,
  userId,
  since,
  res,
  log,
  live: { timings, closing },
}: {
  orgId: Types.ObjectId;
  userId: string;
  since: number | undefined;
  res: Response;
  log: Logger;
  live: LiveUpdates;
}): Promise<void> {
  // Locally the API sees the browser leave. Behind Vercel's rewrite it doesn't: there the
  // browser says goodbye with a request that deletes the record.
  const left = new AbortController();
  res.once('close', () => {
    left.abort();
  });
  const wake = AbortSignal.any([left.signal, closing]);

  const streamId = await registerStream(userId, timings.lifetimeMs);
  const startedAt = Date.now();
  let lastWriteAt = startedAt;
  const write = (text: string) => {
    res.write(text);
    lastWriteAt = Date.now();
  };
  const send = (message: LiveMessage) => {
    write(`data: ${JSON.stringify(message)}\n\n`);
  };

  try {
    // X-Accel-Buffering: asks proxies in between to pass each message on at once.
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'X-Accel-Buffering': 'no',
    });
    send({ type: 'open', streamId: streamId.toString() });

    const sent = new Set<string>();
    let lastReadAt = Math.max(Math.min(since ?? startedAt, startedAt), startedAt - MAX_CATCH_UP_MS);
    while (!left.signal.aborted) {
      const readAt = Date.now();
      const [events, registered] = await Promise.all([
        eventsSince(orgId, lastReadAt - timings.overlapMs),
        LiveStreamModel.exists({ _id: streamId }),
      ]);
      lastReadAt = readAt;
      for (const event of events) {
        if (sent.has(event.id)) continue;
        sent.add(event.id);
        send({ type: event.type, orderId: event.orderId });
      }
      if (registered === null) {
        send({ type: 'end', reason: 'replaced', since: readAt });
        return;
      }
      if (readAt - startedAt >= timings.lifetimeMs || closing.aborted) {
        send({ type: 'end', reason: 'renew', since: readAt });
        return;
      }
      if (Date.now() - lastWriteAt >= timings.heartbeatMs) write(': still here\n\n');
      await sleep(timings.readMs, undefined, { signal: wake }).catch(() => undefined);
    }
  } catch (error) {
    // The status line is long gone, so there is no error answer to give. The stream stops
    // without an `end`, and the dashboard falls back to asking every 30 seconds.
    log.error({ err: error }, 'Live stream failed');
  } finally {
    res.end();
    await LiveStreamModel.deleteOne({ _id: streamId }).catch(() => undefined);
  }
}

interface NewEvent {
  id: string;
  type: OrderEventType;
  orderId: string;
}

/** The shop's events since a moment, by the time inside their ids: an indexed read. */
async function eventsSince(orgId: Types.ObjectId, from: number): Promise<NewEvent[]> {
  const events = await EventModel.find(
    { orgId, _id: { $gte: Types.ObjectId.createFromTime(Math.floor(from / 1000)) } },
    { type: 1, 'data.order.id': 1 },
  )
    .sort({ _id: 1 })
    .lean<{ _id: Types.ObjectId; type: OrderEventType; data: { order: { id: string } } }[]>();
  return events.map(({ _id, type, data }) => ({
    id: _id.toString(),
    type,
    orderId: data.order.id,
  }));
}

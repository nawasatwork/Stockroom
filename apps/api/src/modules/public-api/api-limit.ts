// The public API's limits per shop (ADR 0028): 60 requests in any 60 seconds, and a daily
// quota. Counted in MongoDB, so API traffic can't use up the Redis commands sign-in needs.
import { API_REQUESTS_PER_DAY, API_REQUESTS_PER_MINUTE } from '@stockroom/shared';
import type { PipelineStage, Types } from 'mongoose';
import { isDuplicateKey } from '../../db/errors.ts';
import { withTenant } from '../../lib/tenant-context.ts';
import { ApiUsageModel } from './api-usage.model.ts';
import { createBlockList } from './block-list.ts';

const WINDOW_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** For the X-RateLimit headers: whichever of the two limits is closer. */
export interface ApiLimitState {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Until the next request of the limit's period stops counting; refused: the wait. */
  resetInMs: number;
}

export interface ApiLimiter {
  /** Counts one request of this shop, or refuses it. */
  take(orgId: Types.ObjectId): Promise<ApiLimitState>;
}

export function createApiLimiter(): ApiLimiter {
  const blocked = createBlockList<{ limit: number }>();
  return {
    async take(orgId) {
      const key = orgId.toString();
      const block = blocked.get(key);
      if (block !== undefined) {
        const { resetInMs, note } = block;
        return { allowed: false, limit: note.limit, remaining: 0, resetInMs };
      }
      const state = await count(orgId);
      if (!state.allowed) blocked.add(key, state.resetInMs, { limit: state.limit });
      return state;
    },
  };
}

const TODAY = { $dateToString: { date: '$$NOW', format: '%Y-%m-%d' } };

/**
 * Forget what is over, decide, and note the request: one update of one document, which
 * MongoDB does in one piece. With "read, decide, write", 50 requests at once would all read
 * the same count and all be let in.
 *
 * `$$NOW` is the database's clock. Function instances disagree about the time.
 */
const COUNT_ONE: PipelineStage.Set[] = [
  {
    $set: {
      recent: {
        $filter: {
          input: { $ifNull: ['$recent', []] },
          cond: { $gt: ['$$this', { $subtract: ['$$NOW', WINDOW_MS] }] },
        },
      },
      usedToday: { $cond: [{ $eq: ['$day', TODAY] }, '$usedToday', 0] },
      day: TODAY,
      at: '$$NOW',
    },
  },
  {
    $set: {
      allowed: {
        $and: [
          { $lt: [{ $size: '$recent' }, API_REQUESTS_PER_MINUTE] },
          { $lt: ['$usedToday', API_REQUESTS_PER_DAY] },
        ],
      },
    },
  },
  {
    // Refused requests aren't counted: a client that keeps trying still gets its 60.
    $set: {
      recent: { $cond: ['$allowed', { $concatArrays: ['$recent', ['$$NOW']] }, '$recent'] },
      usedToday: { $cond: ['$allowed', { $add: ['$usedToday', 1] }, '$usedToday'] },
    },
  },
];

async function count(orgId: Types.ObjectId): Promise<ApiLimitState> {
  const update = () =>
    withTenant(orgId, () =>
      ApiUsageModel.findOneAndUpdate({ orgId }, COUNT_ONE, {
        upsert: true,
        returnDocument: 'after',
        updatePipeline: true,
      }).lean(),
    );
  const usage = await update().catch((error: unknown) => {
    // A shop's first requests, at once: one created the document, the other tries again.
    if (isDuplicateKey(error)) return update();
    throw error;
  });

  const now = usage.at.getTime();
  const oldest = Math.min(now, ...usage.recent.map((time) => time.getTime()));
  const minute = {
    limit: API_REQUESTS_PER_MINUTE,
    remaining: API_REQUESTS_PER_MINUTE - usage.recent.length,
    resetInMs: oldest + WINDOW_MS - now,
  };
  const day = {
    limit: API_REQUESTS_PER_DAY,
    remaining: API_REQUESTS_PER_DAY - usage.usedToday,
    resetInMs: DAY_MS - (now % DAY_MS),
  };
  // Both used up: the day's, because waiting for the minute wouldn't help.
  return { allowed: usage.allowed, ...(day.remaining <= minute.remaining ? day : minute) };
}

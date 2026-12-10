// Fixed-window counters shared by every function instance (ADR 0013).
import type { Redis } from 'ioredis';

export interface Counter {
  /** Hits in the current window, including this one for `hit`. */
  count: number;
  /** Milliseconds until the window ends and the count starts again from 0. */
  resetInMs: number;
}

/** What the limiter needs from storage. Redis in the app; an in-memory one in some tests. */
export interface RateLimitStore {
  /** Counts one hit against `key`; the first hit starts a window of `windowMs`. */
  hit(key: string, windowMs: number): Promise<Counter>;
  /** Reads the count without adding to it. */
  peek(key: string): Promise<Counter>;
  /** Forgets the key (e.g. failed sign-ins after a successful one). */
  reset(key: string): Promise<void>;
}

/**
 * INCR and, on the first hit, PEXPIRE, in one atomic step. Run as a Lua script because two
 * separate commands could be interrupted between them (a crash after INCR would leave a
 * counter that never expires, locking someone out forever).
 */
const HIT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return {count, redis.call('PTTL', KEYS[1])}
`;

const PEEK = `
local count = tonumber(redis.call('GET', KEYS[1]) or '0')
return {count, redis.call('PTTL', KEYS[1])}
`;

/** All keys share one prefix, so they are easy to find and never clash with other data. */
const PREFIX = 'rl:';

export function createRedisRateLimitStore(redis: Redis): RateLimitStore {
  return {
    async hit(key, windowMs) {
      return toCounter(await redis.eval(HIT, 1, PREFIX + key, windowMs));
    },
    async peek(key) {
      return toCounter(await redis.eval(PEEK, 1, PREFIX + key));
    },
    async reset(key) {
      await redis.del(PREFIX + key);
    },
  };
}

/** The scripts return [count, pttl]. PTTL is -2 for a missing key, -1 for no expiry. */
function toCounter(reply: unknown): Counter {
  if (!Array.isArray(reply) || reply.length !== 2) {
    throw new Error('Unexpected rate-limit script reply');
  }
  const [count, ttl] = reply as [unknown, unknown];
  return { count: Number(count), resetInMs: Math.max(0, Number(ttl)) };
}

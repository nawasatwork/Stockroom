import type { Counter, RateLimitStore } from '../../src/modules/rate-limit/store.ts';

/**
 * Same behaviour as the Redis store, kept in memory: for tests about something other than
 * rate limiting, so they need no Redis. The Redis store itself is tested against a real
 * Redis in rate-limit.test.ts.
 */
export function createMemoryRateLimitStore(): RateLimitStore & { clear(): void } {
  const counters = new Map<string, { count: number; resetAt: number }>();
  const read = (key: string): Counter => {
    const entry = counters.get(key);
    if (entry === undefined || entry.resetAt <= Date.now()) return { count: 0, resetInMs: 0 };
    return { count: entry.count, resetInMs: entry.resetAt - Date.now() };
  };
  return {
    hit(key, windowMs) {
      const current = read(key);
      const resetAt = current.count === 0 ? Date.now() + windowMs : Date.now() + current.resetInMs;
      counters.set(key, { count: current.count + 1, resetAt });
      return Promise.resolve(read(key));
    },
    peek: (key) => Promise.resolve(read(key)),
    reset(key) {
      counters.delete(key);
      return Promise.resolve();
    },
    clear: () => {
      counters.clear();
    },
  };
}

/** Never limits anything: every hit counts as the first. For tests not about limits. */
export const unlimitedRateLimitStore: RateLimitStore = {
  hit: (_key, windowMs) => Promise.resolve({ count: 1, resetInMs: windowMs }),
  peek: () => Promise.resolve({ count: 0, resetInMs: 0 }),
  reset: () => Promise.resolve(),
};

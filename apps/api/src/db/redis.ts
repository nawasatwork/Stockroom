import { Redis } from 'ioredis';
import type { Logger } from 'pino';
import type { ReadinessCheck } from '../modules/health/health.routes.ts';

/**
 * Creates the Redis client used by the API (rate limiting from M1).
 *
 * - lazyConnect: nothing happens until `connect()` is awaited at startup, so a bad
 *   REDIS_URL fails startup loudly instead of retrying in the background.
 * - enableOfflineQueue: false: while Redis is unreachable, commands fail immediately
 *   instead of piling up in memory and hanging requests. Callers decide what an outage
 *   means for them (M1 decides whether rate limiting fails open or closed).
 *
 * BullMQ (M4) needs different settings and will get its own connections.
 */
export function createRedis(url: string, logger: Logger): Redis {
  const log = logger.child({ component: 'redis' });
  const redis = new Redis(url, { lazyConnect: true, enableOfflineQueue: false });

  // Without an 'error' listener, connection errors are reported as unhandled.
  redis.on('error', (error: unknown) => {
    log.error({ err: error }, 'Redis error');
  });
  redis.on('ready', () => {
    log.info('Redis ready');
  });
  redis.on('reconnecting', () => {
    log.warn('Redis reconnecting');
  });

  return redis;
}

export function redisReadinessCheck(redis: Redis): ReadinessCheck {
  return { name: 'redis', check: () => redis.ping() };
}

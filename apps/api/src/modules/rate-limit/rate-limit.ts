// Per-IP request limits (auth, invites, the public shop), as Express middleware (ADR 0013).
import type { RequestHandler } from 'express';
import { ErrorCode } from '@stockroom/shared';
import { AppError } from '../../lib/errors.ts';
import { rateLimitIp } from './client-key.ts';
import type { RateLimitStore } from './store.ts';

export interface Policy {
  /** Short name, part of the Redis key: "login-ip". */
  name: string;
  limit: number;
  windowMs: number;
}

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;

/** Allows `limit` requests per window from one client IP; the next gets 429. */
export function limitByIp(store: RateLimitStore, policy: Policy): RequestHandler {
  return async (req, _res, next) => {
    const key = `${policy.name}:${rateLimitIp(req.ip ?? 'unknown')}`;
    const counter = await withStore(() => store.hit(key, policy.windowMs));
    if (counter.count > policy.limit) {
      req.log.info({ rateLimit: { policy: policy.name, key: 'ip' } }, 'Rate limit reached');
      next(tooManyRequests(counter.resetInMs));
      return;
    }
    next();
  };
}

/**
 * The 429 error, with Retry-After in whole seconds (at least 1). The draft IETF RateLimit
 * headers are not sent yet: the draft is still changing (ADR 0013, amendment).
 */
export function tooManyRequests(resetInMs: number): AppError {
  return new AppError(429, ErrorCode.RATE_LIMITED, 'Too many requests', {
    detail: 'Too many attempts. Wait a little and try again.',
    retryAfterSeconds: Math.max(1, Math.ceil(resetInMs / 1000)),
  });
}

/**
 * Runs a store operation; if Redis is unreachable, the request fails with 503 instead of
 * going through unlimited. An outage must never switch brute-force protection off
 * (fail closed, ADR 0013).
 */
export async function withStore<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw new AppError(503, ErrorCode.SERVICE_UNAVAILABLE, 'Service unavailable', {
      detail: 'This is temporarily unavailable. Try again shortly.',
      cause: error,
    });
  }
}

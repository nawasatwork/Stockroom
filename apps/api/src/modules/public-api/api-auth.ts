// The gate in front of every /api/v1 route: who is calling, for which shop, and is there
// something left of its limits (ADRs 0027 and 0028).
//
// Only `Authorization: Bearer` is read. Cookies are ignored here, as keys are ignored on the
// dashboard's routes, so neither can stand in for the other.
import { ErrorCode, type ApiScope } from '@stockroom/shared';
import type { Request, RequestHandler, Response } from 'express';
import type { Types } from 'mongoose';
import { runAfterResponse } from '../../lib/background.ts';
import { AppError } from '../../lib/errors.ts';
import { enterTenant } from '../../lib/tenant-context.ts';
import { looksLikeApiKey } from '../api-keys/api-key.ts';
import { findApiCaller, noteApiKeyUse, type ApiCaller } from '../api-keys/api-keys.service.ts';
import { rateLimitIp } from '../rate-limit/client-key.ts';
import { MINUTE, tooManyRequests, withStore, type Policy } from '../rate-limit/rate-limit.ts';
import type { RateLimitStore } from '../rate-limit/store.ts';
import { createApiLimiter, type ApiLimitState } from './api-limit.ts';
import { createBlockList } from './block-list.ts';

/** Keys that never existed, per IP address. */
export const UNKNOWN_KEY_LIMIT = {
  name: 'api-unknown-key-ip',
  limit: 30,
  windowMs: 10 * MINUTE,
} as const satisfies Policy;

export interface ApiActor {
  orgId: Types.ObjectId;
  keyId: string;
}

const callers = new WeakMap<Request, ApiCaller>();

export function apiKeyAccess(rateLimitStore: RateLimitStore): RequestHandler {
  const limiter = createApiLimiter();
  const blockedIps = createBlockList<null>();

  return async (req, res, next) => {
    const secret = bearerToken(req);
    // No database for something that can't be a key.
    if (secret === null || !looksLikeApiKey(secret)) throw unauthenticated(res);

    const ip = rateLimitIp(req.ip ?? 'unknown');
    const block = blockedIps.get(ip);
    if (block !== undefined) throw tooManyRequests(block.resetInMs);

    const caller = await findApiCaller(secret);
    if (caller === 'unknown') {
      const counter = await withStore(() =>
        rateLimitStore.hit(`${UNKNOWN_KEY_LIMIT.name}:${ip}`, UNKNOWN_KEY_LIMIT.windowMs),
      );
      if (counter.count > UNKNOWN_KEY_LIMIT.limit) {
        blockedIps.add(ip, counter.resetInMs, null);
        req.log.info(
          { rateLimit: { policy: UNKNOWN_KEY_LIMIT.name, key: 'ip' } },
          'Rate limit reached',
        );
        throw tooManyRequests(counter.resetInMs);
      }
      throw unauthenticated(res);
    }
    // Not counted: a forgotten script must not block a good key on the same network.
    if (caller === 'unusable') throw unauthenticated(res);

    const limit = await limiter.take(caller.orgId);
    setLimitHeaders(res, limit);
    if (!limit.allowed) {
      throw new AppError(429, ErrorCode.RATE_LIMITED, 'Too many requests', {
        detail: `This shop's limit of ${String(limit.limit)} requests is used up. The Retry-After header says how many seconds to wait.`,
        retryAfterSeconds: seconds(limit.resetInMs),
      });
    }

    runAfterResponse('note API key use', () => noteApiKeyUse(caller));
    callers.set(req, caller);
    enterTenant(caller.orgId, next);
  };
}

/** 403 unless the key has the scope; null is for routes open to any key. */
export function requireScope(scope: ApiScope | null): RequestHandler {
  return (req, _res, next) => {
    if (scope !== null && !callerOf(req).scopes.includes(scope)) {
      throw new AppError(403, ErrorCode.INSUFFICIENT_SCOPE, 'Not allowed for this key', {
        detail: `This needs a key with the permission ${scope}.`,
      });
    }
    next();
  };
}

/** The shop the key belongs to, and the key, which history will name. */
export function apiActor(req: Request): ApiActor {
  const { orgId, keyId } = callerOf(req);
  return { orgId, keyId: keyId.toString() };
}

function callerOf(req: Request): ApiCaller {
  const caller = callers.get(req);
  if (caller === undefined) throw new Error('A public API route runs without apiKeyAccess');
  return caller;
}

function bearerToken(req: Request): string | null {
  return /^Bearer +(\S+)$/i.exec(req.get('authorization') ?? '')?.[1] ?? null;
}

/** The same for a missing, mistyped, unknown, revoked and expired key. */
function unauthenticated(res: Response): AppError {
  res.setHeader('WWW-Authenticate', 'Bearer');
  return new AppError(401, ErrorCode.UNAUTHENTICATED, 'Not authenticated', {
    detail:
      'Send a valid API key as "Authorization: Bearer srk_...". A key stops working when it expires or is revoked.',
  });
}

function setLimitHeaders(res: Response, { limit, remaining, resetInMs }: ApiLimitState): void {
  res.setHeader('X-RateLimit-Limit', String(limit));
  res.setHeader('X-RateLimit-Remaining', String(remaining));
  res.setHeader('X-RateLimit-Reset', String(seconds(resetInMs)));
}

const seconds = (ms: number) => Math.max(1, Math.ceil(ms / 1000));

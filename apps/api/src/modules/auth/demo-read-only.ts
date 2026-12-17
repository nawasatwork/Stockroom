// The demo is read-only (ADR 0030), by one rule in one place: for a demo visitor's session,
// every request that isn't a read is refused before any route runs. A route added later is
// closed to the demo without anyone having to remember it; every-route.test.ts checks.
//
// Mounted in front of the routes that go by the dashboard's cookies. The public shop, the
// public API (keys, not cookies), the scheduler and Stripe's webhook come before it: they
// never look at a session, so a visitor can still buy from the demo shop in another window.
import { ErrorCode } from '@stockroom/shared';
import type { RequestHandler } from 'express';
import { AppError } from '../../lib/errors.ts';
import type { AccessTokens } from './access-token.ts';
import { ACCESS_COOKIE, readCookie } from './cookies.ts';

/** Reads change nothing. */
const READS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * What a demo visitor may still send: the session's own refresh and sign-out, and the
 * routes for signed-out people, which never act as the visitor's account. So a visitor who
 * wants an account can sign up or sign in straight from the demo.
 */
export const DEMO_ALLOWED = new Set([
  '/api/auth/refresh',
  '/api/auth/logout',
  '/api/auth/register',
  '/api/auth/login',
  '/api/auth/verify-email',
  '/api/auth/forgot-password',
  '/api/auth/reset-password',
]);

export function demoReadOnly(accessTokens: AccessTokens): RequestHandler {
  return async (req, _res, next) => {
    if (READS.has(req.method) || DEMO_ALLOWED.has(req.path)) {
      next();
      return;
    }
    const token = readCookie(req, ACCESS_COOKIE);
    // No token, or one that is expired or forged: not this rule's business. The route's own
    // authenticate() answers 401, the dashboard refreshes, and the fresh token says "demo".
    const result = token === undefined ? undefined : await accessTokens.verify(token);
    if (result?.ok === true && result.claims.demo === true) {
      next(demoReadOnlyError());
      return;
    }
    next();
  };
}

export function demoReadOnlyError(detail?: string): AppError {
  return new AppError(403, ErrorCode.DEMO_READ_ONLY, 'The demo is read-only', {
    detail:
      detail ??
      'This is the public demo: you can look at everything, but not change it. Create an account to try it for real.',
  });
}

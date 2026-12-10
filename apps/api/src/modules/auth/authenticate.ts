// Route guard: lets a request through only with a valid access token, and records who
// it is (read it with requireAuth). Checks the signature and expiry only, with no database read
// (ADR 0009).
import type { Request, RequestHandler } from 'express';
import { ErrorCode } from '@stockroom/shared';
import { AppError } from '../../lib/errors.ts';
import type { AccessTokenClaims, AccessTokens } from './access-token.ts';
import { ACCESS_COOKIE, readCookie } from './cookies.ts';

/**
 * Who each authenticated request belongs to. A WeakMap keyed by the request object rather
 * than a new property on Express's Request type: no global type changes, and the entry
 * disappears with the request.
 */
const authByRequest = new WeakMap<Request, AccessTokenClaims>();

export function authenticate(accessTokens: AccessTokens): RequestHandler {
  return async (req, _res, next) => {
    const token = readCookie(req, ACCESS_COOKIE);
    if (token === undefined) {
      next(unauthenticated('Sign in required.'));
      return;
    }
    const result = await accessTokens.verify(token);
    if (!result.ok) {
      next(
        unauthenticated(
          result.reason === 'expired' ? 'Access token expired.' : 'Invalid access token.',
        ),
      );
      return;
    }
    authByRequest.set(req, result.claims);
    next();
  };
}

/** The signed-in user on a route behind `authenticate`. Throws if used anywhere else. */
export function requireAuth(req: Request): AccessTokenClaims {
  const auth = authByRequest.get(req);
  if (auth === undefined) throw new Error('requireAuth() used on a route without authenticate');
  return auth;
}

export function unauthenticated(detail: string): AppError {
  return new AppError(401, ErrorCode.UNAUTHENTICATED, 'Not signed in', { detail });
}

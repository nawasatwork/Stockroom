// HTTP layer for sign-up, sign-in, refresh, sign-out and the current user. Parses and
// validates input, calls the services, sets or clears cookies. No business logic here.
import {
  ErrorCode,
  loginRequestSchema,
  registerRequestSchema,
  type LoginResponse,
  type MeResponse,
  type RegisterResponse,
} from '@stockroom/shared';
import { Router, type Request } from 'express';
import { AppError } from '../../lib/errors.ts';
import { createLoginGuard } from '../rate-limit/login-guard.ts';
import { HOUR, limitByIp, MINUTE, type Policy } from '../rate-limit/rate-limit.ts';
import type { RateLimitStore } from '../rate-limit/store.ts';
import { toUserDto } from '../users/user.model.ts';
import type { AccessTokens } from './access-token.ts';
import { findUser, login, register } from './auth.service.ts';
import { authenticate, requireAuth, unauthenticated } from './authenticate.ts';
import { clearAuthCookies, readCookie, REFRESH_COOKIE, setAuthCookies } from './cookies.ts';
import { refreshSession, revokeByRefreshToken, type ClientInfo } from './sessions.service.ts';

/** Per-IP limits for the auth endpoints (ADR 0013). */
export const AUTH_LIMITS = {
  register: { name: 'register-ip', limit: 5, windowMs: HOUR },
  login: { name: 'login-ip', limit: 20, windowMs: 10 * MINUTE },
  refresh: { name: 'refresh-ip', limit: 60, windowMs: MINUTE },
} as const satisfies Record<string, Policy>;

export interface AuthRouterDependencies {
  accessTokens: AccessTokens;
  rateLimitStore: RateLimitStore;
}

export function authRouter({ accessTokens, rateLimitStore }: AuthRouterDependencies): Router {
  const router = Router();
  const loginGuard = createLoginGuard(rateLimitStore);
  const limit = (policy: Policy) => limitByIp(rateLimitStore, policy);

  // 202 Accepted, not 201 Created: the same answer whether or not an account was made.
  router.post('/auth/register', limit(AUTH_LIMITS.register), async (req, res) => {
    await register(registerRequestSchema.parse(req.body));
    res.status(202).json({ status: 'check-email' } satisfies RegisterResponse);
  });

  router.post('/auth/login', limit(AUTH_LIMITS.login), async (req, res) => {
    const input = loginRequestSchema.parse(req.body);
    const signedIn = await login(input, clientInfo(req), accessTokens, loginGuard);
    setAuthCookies(res, signedIn);
    res.json({ user: toUserDto(signedIn.user) } satisfies LoginResponse);
  });

  // Rotates the refresh token and issues a new access token (ADR 0009). Called by the
  // dashboard when a request gets 401 UNAUTHENTICATED.
  router.post('/auth/refresh', limit(AUTH_LIMITS.refresh), async (req, res) => {
    const result = await refreshSession(readCookie(req, REFRESH_COOKIE));
    if (result.ok) {
      const { session, refreshToken } = result;
      const accessToken = await accessTokens.sign({
        userId: session.userId.toString(),
        sessionId: session._id.toString(),
      });
      setAuthCookies(res, { accessToken, refreshToken, refreshExpiresAt: session.expiresAt });
      res.status(204).end();
      return;
    }
    if (result.reason === 'superseded') {
      // Leave the cookies alone: the browser already holds the newer ones that the other
      // request received. Clearing them here would sign the user out.
      throw new AppError(401, ErrorCode.REFRESH_SUPERSEDED, 'Refresh already done', {
        detail: 'Another request refreshed this session a moment ago. Retry the request.',
      });
    }
    clearAuthCookies(res);
    throw unauthenticated(
      result.reason === 'reused'
        ? 'This session was ended because an old sign-in token was used again.'
        : 'Sign in again.',
    );
  });

  // No authenticate(): signing out must work even with an expired access token. The
  // refresh cookie (sent only to /api/auth/*) identifies the session to end.
  router.post('/auth/logout', async (req, res) => {
    await revokeByRefreshToken(readCookie(req, REFRESH_COOKIE));
    clearAuthCookies(res);
    res.status(204).end();
  });

  router.get('/me', authenticate(accessTokens), async (req, res) => {
    const user = await findUser(requireAuth(req).userId);
    // A valid token for a deleted user: treat as signed out.
    if (user === null) throw unauthenticated('Account no longer exists.');
    res.json({ user: toUserDto(user) } satisfies MeResponse);
  });

  return router;
}

export function clientInfo(req: Request): ClientInfo {
  return { ip: req.ip ?? '', userAgent: req.get('user-agent') ?? '' };
}

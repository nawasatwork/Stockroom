// HTTP layer for sign-up, sign-in, refresh, sign-out and the current user. Parses and
// validates input, calls the services, sets or clears cookies. No business logic here.
import {
  ErrorCode,
  forgotPasswordRequestSchema,
  loginRequestSchema,
  registerRequestSchema,
  resetPasswordRequestSchema,
  verifyEmailRequestSchema,
  type CheckEmailResponse,
  type LoginResponse,
  type MeResponse,
} from '@stockroom/shared';
import { Router, type Request } from 'express';
import { AppError } from '../../lib/errors.ts';
import { createLoginGuard } from '../rate-limit/login-guard.ts';
import { HOUR, limitByIp, MINUTE, type Policy } from '../rate-limit/rate-limit.ts';
import type { RateLimitStore } from '../rate-limit/store.ts';
import { listMembershipsForUser } from '../orgs/orgs.service.ts';
import { toUserDto } from '../users/user.model.ts';
import type { AccessTokens } from './access-token.ts';
import type { Jobs } from '../jobs/jobs.service.ts';
import {
  findUser,
  login,
  register,
  requestPasswordReset,
  resendVerification,
  resetPassword,
  startDemoSession,
  verifyEmail,
} from './auth.service.ts';
import { authenticate, requireAuth, unauthenticated } from './authenticate.ts';
import { clearAuthCookies, readCookie, REFRESH_COOKIE, setAuthCookies } from './cookies.ts';
import { refreshSession, revokeByRefreshToken, type ClientInfo } from './sessions.service.ts';

/** Per-IP limits for the auth endpoints (ADR 0013). */
export const AUTH_LIMITS = {
  register: { name: 'register-ip', limit: 5, windowMs: HOUR },
  login: { name: 'login-ip', limit: 20, windowMs: 10 * MINUTE },
  refresh: { name: 'refresh-ip', limit: 60, windowMs: MINUTE },
  forgotPassword: { name: 'forgot-password-ip', limit: 5, windowMs: HOUR },
  resendVerification: { name: 'resend-verification-ip', limit: 5, windowMs: HOUR },
  // Guessing a 256-bit token is hopeless; this only stops a client hammering the database.
  emailLink: { name: 'email-link-ip', limit: 30, windowMs: 10 * MINUTE },
  // Each demo visit is a session row for an hour (ADR 0030).
  demo: { name: 'demo-ip', limit: 10, windowMs: HOUR },
} as const satisfies Record<string, Policy>;

export interface AuthRouterDependencies {
  accessTokens: AccessTokens;
  rateLimitStore: RateLimitStore;
  jobs: Jobs;
}

const CHECK_EMAIL = { status: 'check-email' } as const satisfies CheckEmailResponse;

export function authRouter({ accessTokens, rateLimitStore, jobs }: AuthRouterDependencies): Router {
  const router = Router();
  const loginGuard = createLoginGuard(rateLimitStore);
  const limit = (policy: Policy) => limitByIp(rateLimitStore, policy);

  // 202 Accepted, not 201 Created: the same answer whether or not an account was made.
  router.post('/auth/register', limit(AUTH_LIMITS.register), async (req, res) => {
    await register(registerRequestSchema.parse(req.body), jobs);
    res.status(202).json(CHECK_EMAIL);
  });

  router.post('/auth/verify-email', limit(AUTH_LIMITS.emailLink), async (req, res) => {
    await verifyEmail(verifyEmailRequestSchema.parse(req.body));
    res.status(204).end();
  });

  router.post(
    '/auth/resend-verification',
    limit(AUTH_LIMITS.resendVerification),
    authenticate(accessTokens),
    (req, res) => {
      resendVerification(requireAuth(req).userId, jobs);
      res.status(202).json(CHECK_EMAIL);
    },
  );

  // Same 202 for every email, known or not (ADR 0014).
  router.post('/auth/forgot-password', limit(AUTH_LIMITS.forgotPassword), (req, res) => {
    requestPasswordReset(forgotPasswordRequestSchema.parse(req.body), jobs);
    res.status(202).json(CHECK_EMAIL);
  });

  // Every session is revoked, including any this browser had: clear its cookies too.
  router.post('/auth/reset-password', limit(AUTH_LIMITS.emailLink), async (req, res) => {
    await resetPassword(resetPasswordRequestSchema.parse(req.body), jobs);
    clearAuthCookies(res);
    res.status(204).end();
  });

  router.post('/auth/login', limit(AUTH_LIMITS.login), async (req, res) => {
    const input = loginRequestSchema.parse(req.body);
    const signedIn = await login(input, clientInfo(req), accessTokens, loginGuard);
    setAuthCookies(res, signedIn);
    res.json({ user: toUserDto(signedIn.user) } satisfies LoginResponse);
  });

  // "Look around the demo" (ADR 0030): signed in at once, read-only, for an hour.
  router.post('/auth/demo', limit(AUTH_LIMITS.demo), async (req, res) => {
    const signedIn = await startDemoSession(clientInfo(req), accessTokens);
    setAuthCookies(res, signedIn);
    const memberships = await listMembershipsForUser(signedIn.user._id.toString());
    res.json({ user: toUserDto(signedIn.user), memberships, demo: true } satisfies MeResponse);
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
        demo: session.demo,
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
    const { userId, demo = false } = requireAuth(req);
    const user = await findUser(userId);
    // A valid token for a deleted user: treat as signed out.
    if (user === null) throw unauthenticated('Account no longer exists.');
    const memberships = await listMembershipsForUser(user._id.toString());
    res.json({ user: toUserDto(user), memberships, demo } satisfies MeResponse);
  });

  return router;
}

export function clientInfo(req: Request): ClientInfo {
  return { ip: req.ip ?? '', userAgent: req.get('user-agent') ?? '' };
}

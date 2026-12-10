// HTTP layer for sign-up, sign-in, sign-out and the current user. Parses and validates
// input, calls the service, sets or clears cookies. No business logic here.
import {
  loginRequestSchema,
  registerRequestSchema,
  type LoginResponse,
  type MeResponse,
  type RegisterResponse,
} from '@stockroom/shared';
import { Router, type Request } from 'express';
import { toUserDto } from '../users/user.model.ts';
import type { AccessTokens } from './access-token.ts';
import { findUser, login, logout, register, type ClientInfo } from './auth.service.ts';
import { authenticate, requireAuth, unauthenticated } from './authenticate.ts';
import { clearAuthCookies, readCookie, REFRESH_COOKIE, setAuthCookies } from './cookies.ts';

export function authRouter(accessTokens: AccessTokens): Router {
  const router = Router();

  // 202 Accepted, not 201 Created: the same answer whether or not an account was made.
  router.post('/auth/register', async (req, res) => {
    await register(registerRequestSchema.parse(req.body));
    res.status(202).json({ status: 'check-email' } satisfies RegisterResponse);
  });

  router.post('/auth/login', async (req, res) => {
    const signedIn = await login(loginRequestSchema.parse(req.body), clientInfo(req), accessTokens);
    setAuthCookies(res, signedIn);
    res.json({ user: toUserDto(signedIn.user) } satisfies LoginResponse);
  });

  // No authenticate(): signing out must work even with an expired access token. The
  // refresh cookie (sent only to /api/auth/*) identifies the session to end.
  router.post('/auth/logout', async (req, res) => {
    await logout(readCookie(req, REFRESH_COOKIE));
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

function clientInfo(req: Request): ClientInfo {
  return { ip: req.ip ?? '', userAgent: req.get('user-agent') ?? '' };
}

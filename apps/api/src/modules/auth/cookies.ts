// The two sign-in cookies (ADR 0009): names, attributes, setting, clearing and reading.
//
// __Host- prefix: the browser refuses the cookie unless it is Secure, has Path=/ and has
// no Domain, so only this exact host can set it. __Secure- only requires Secure; the
// refresh cookie needs it because it is scoped to Path=/api/auth.
import type { CookieOptions, Request, Response } from 'express';
import { ACCESS_TOKEN_TTL_SECONDS } from './access-token.ts';

export const ACCESS_COOKIE = '__Host-access';
export const REFRESH_COOKIE = '__Secure-refresh';

const AUTH_COOKIES: ReadonlySet<string> = new Set([ACCESS_COOKIE, REFRESH_COOKIE]);

/**
 * True if a `Cookie` request header contains one of our sign-in cookies.
 * Only the names are looked at; values are never read here.
 */
export function hasAuthCookie(cookieHeader: string | undefined): boolean {
  if (cookieHeader === undefined) return false;
  return cookieHeader.split(';').some((pair) => {
    const name = pair.split('=', 1)[0]?.trim() ?? '';
    return AUTH_COOKIES.has(name);
  });
}

/** The refresh cookie is only ever sent to these endpoints, never with other requests. */
export const REFRESH_COOKIE_PATH = '/api/auth';

/**
 * Attributes shared by both cookies (ADR 0009):
 * - httpOnly: JavaScript cannot read them, so an XSS bug cannot steal them.
 * - secure: HTTPS only. Browsers treat http://localhost as secure, so local dev works.
 * - sameSite lax: not sent on cross-site POSTs; ADR 0010 adds the Fetch Metadata check.
 */
const BASE: CookieOptions = { httpOnly: true, secure: true, sameSite: 'lax' };

export function setAuthCookies(
  res: Response,
  tokens: { accessToken: string; refreshToken: string; refreshExpiresAt: Date },
): void {
  // The access cookie lives exactly as long as the token inside it. Once it's gone the
  // browser stops sending it, the API answers 401, and the dashboard refreshes.
  res.cookie(ACCESS_COOKIE, tokens.accessToken, {
    ...BASE,
    path: '/',
    maxAge: ACCESS_TOKEN_TTL_SECONDS * 1000,
  });
  // The refresh cookie lives as long as the session can: a refresh does not extend the
  // 30-day maximum, so the cookie shouldn't outlive it either.
  res.cookie(REFRESH_COOKIE, tokens.refreshToken, {
    ...BASE,
    path: REFRESH_COOKIE_PATH,
    maxAge: Math.max(0, tokens.refreshExpiresAt.getTime() - Date.now()),
  });
}

/** Browsers only delete a cookie when name, path and attributes match the original. */
export function clearAuthCookies(res: Response): void {
  res.clearCookie(ACCESS_COOKIE, { ...BASE, path: '/' });
  res.clearCookie(REFRESH_COOKIE, { ...BASE, path: REFRESH_COOKIE_PATH });
}

/**
 * Reads one cookie from the Cookie header. Express does not parse cookies itself, and our
 * own values are base64url or JWTs (no quotes, no escaping), so a full parser library is
 * not needed. The first occurrence wins, like browsers' own document.cookie order.
 */
export function readCookie(req: Request, name: string): string | undefined {
  const header = req.get('cookie');
  if (header === undefined) return undefined;
  for (const pair of header.split(';')) {
    const separator = pair.indexOf('=');
    if (separator === -1) continue;
    if (pair.slice(0, separator).trim() !== name) continue;
    const value = pair.slice(separator + 1).trim();
    return value === '' ? undefined : value;
  }
  return undefined;
}

// Request-level security: response headers, CSRF protection and the JSON-only rule.
// The reasoning is in ADR 0010 (CSRF) and the M1 design note (headers).
import type { IncomingHttpHeaders } from 'node:http';
import type { RequestHandler } from 'express';
import { ErrorCode } from '@stockroom/shared';
import { AppError } from '../lib/errors.ts';
import { hasAuthCookie } from '../modules/auth/cookies.ts';

/** Methods that must never change state, so they need no CSRF check. */
const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Headers for every API response. The API only ever returns JSON, so it can use the
 * strictest settings:
 * - Cache-Control: no-store: responses are per-user; no browser, proxy or CDN may keep them.
 * - X-Content-Type-Options: nosniff: browsers must trust our Content-Type and never
 *   "sniff" a JSON response into HTML or script.
 * - Content-Security-Policy: if a response is ever opened as a page, it may load nothing
 *   and may not be framed (clickjacking).
 * - Referrer-Policy: no-referrer: nothing from our URLs leaks to other sites.
 */
export const securityHeaders: RequestHandler = (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
};

/**
 * Rejects state-changing requests that carry sign-in cookies but did not come from our
 * own dashboard (ADR 0010).
 *
 * 1. Sec-Fetch-Site present (every current browser sends it, and pages cannot forge it):
 *    it must be "same-origin". "same-site" is rejected too: a sibling subdomain is not us.
 * 2. Absent: the Origin header must equal APP_ORIGIN.
 * 3. Neither present: a non-browser client (curl, a server, a webhook sender). Allowed only
 *    without sign-in cookies; with no cookies there is no session to ride on.
 */
export function csrfProtection(appOrigin: string): RequestHandler {
  return (req, _res, next) => {
    if (SAFE_METHODS.has(req.method)) {
      next();
      return;
    }

    const fetchSite = req.get('sec-fetch-site');
    const origin = req.get('origin');

    let allowed: boolean;
    let reason: string;
    if (fetchSite !== undefined) {
      allowed = fetchSite === 'same-origin';
      reason = `sec-fetch-site=${fetchSite}`;
    } else if (origin !== undefined) {
      allowed = origin === appOrigin;
      reason = 'origin mismatch';
    } else {
      allowed = !hasAuthCookie(req.get('cookie'));
      reason = 'no origin information with sign-in cookies';
    }

    if (allowed) {
      next();
      return;
    }
    req.log.warn({ csrf: { reason, origin } }, 'CSRF check rejected request');
    next(
      new AppError(403, ErrorCode.CSRF_REJECTED, 'Cross-site request rejected', {
        detail: 'This request did not come from the Stockroom dashboard.',
      }),
    );
  };
}

/**
 * State-changing requests may only carry JSON bodies. HTML forms cannot send JSON, so a
 * form on another site can never produce a request our routes would accept. Requests
 * without a body (e.g. POST /auth/logout) are fine.
 */
export const requireJsonBody: RequestHandler = (req, _res, next) => {
  if (SAFE_METHODS.has(req.method) || !hasBody(req.headers)) {
    next();
    return;
  }
  if (req.is('application/json') === 'application/json') {
    next();
    return;
  }
  next(
    new AppError(415, ErrorCode.UNSUPPORTED_MEDIA_TYPE, 'Unsupported media type', {
      detail: 'Request bodies must be JSON (Content-Type: application/json).',
    }),
  );
};

/** Node's own rule: a request has a body if it is chunked or has a non-zero length. */
function hasBody(headers: IncomingHttpHeaders): boolean {
  if (headers['transfer-encoding'] !== undefined) return true;
  const length = headers['content-length'];
  return length !== undefined && length !== '0';
}

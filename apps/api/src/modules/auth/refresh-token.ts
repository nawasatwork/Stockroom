// Refresh token format (ADR 0009, amendment 2026-12-10):
//
//   <sessionKey>.<secret>
//
// - sessionKey: 128 random bits, fixed for the life of the session. It says which session
//   a token belongs to, and appears nowhere else (not in access tokens, not in API
//   responses), so knowing it requires having held one of the session's tokens.
// - secret: 256 random bits, replaced on every refresh. Only its SHA-256 is stored.
//
// Why the key: with it, a token whose secret is no longer current is recognised as
// belonging to this session however many rotations ago it was issued. That is a replay
// of an old token, so the session is revoked. Without the key, a token two rotations old
// would just be "unknown" and theft would go unnoticed.
import { randomBytes } from 'node:crypto';
import { generateToken } from '../../lib/secure-token.ts';

export interface RefreshTokenParts {
  sessionKey: string;
  secret: string;
}

const PART = /^[A-Za-z0-9_-]+$/;

export function newSessionKey(): string {
  return randomBytes(16).toString('base64url');
}

export function newRefreshToken(sessionKey: string): { token: string; secret: string } {
  const secret = generateToken();
  return { token: `${sessionKey}.${secret}`, secret };
}

/** Splits a cookie value into its parts; anything malformed is simply not a token. */
export function parseRefreshToken(token: string | undefined): RefreshTokenParts | undefined {
  if (token === undefined || token.length > 200) return undefined;
  const [sessionKey, secret, ...rest] = token.split('.');
  if (rest.length > 0 || sessionKey === undefined || secret === undefined) return undefined;
  if (!PART.test(sessionKey) || !PART.test(secret)) return undefined;
  return { sessionKey, secret };
}

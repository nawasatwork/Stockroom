// The short-lived access token (ADR 0009): a JWT signed with HS256 by `jose`.
// Verified without any database read; that is its whole purpose. It carries who the user
// is, which session it belongs to, and whether that session is a demo visitor's (ADR 0030),
// and nothing else: no roles, no email. Roles are read fresh on every organisation request,
// so changes apply immediately.
import { errors, jwtVerify, SignJWT } from 'jose';

export const ACCESS_TOKEN_TTL_SECONDS = 10 * 60;

const ISSUER = 'stockroom-api';
const AUDIENCE = 'stockroom-dashboard';
const ALGORITHM = 'HS256';

export interface AccessTokenClaims {
  userId: string;
  sessionId: string;
  /**
   * A visitor looking around the demo (ADR 0030): everything is read-only. In the token so
   * the guard needs no database read; a session never changes between demo and not.
   */
  demo?: boolean;
}

export interface AccessTokenSecrets {
  /** Signs new tokens and verifies. */
  current: string;
  /** Verifies only, during a secret rotation, so nobody is signed out by it. */
  previous?: string | undefined;
}

export type AccessTokenResult =
  { ok: true; claims: AccessTokenClaims } | { ok: false; reason: 'expired' | 'invalid' };

export interface AccessTokens {
  sign(claims: AccessTokenClaims): Promise<string>;
  verify(token: string): Promise<AccessTokenResult>;
}

export function createAccessTokens(secrets: AccessTokenSecrets): AccessTokens {
  const encoder = new TextEncoder();
  const signingKey = encoder.encode(secrets.current);
  const verifyKeys = [secrets.current, secrets.previous]
    .filter((secret): secret is string => secret !== undefined)
    .map((secret) => encoder.encode(secret));

  return {
    sign: ({ userId, sessionId, demo = false }) =>
      new SignJWT(demo ? { sid: sessionId, demo: true } : { sid: sessionId })
        .setProtectedHeader({ alg: ALGORITHM, typ: 'JWT' })
        .setSubject(userId)
        .setIssuer(ISSUER)
        .setAudience(AUDIENCE)
        .setIssuedAt()
        .setExpirationTime(`${String(ACCESS_TOKEN_TTL_SECONDS)}s`)
        .sign(signingKey),

    async verify(token) {
      for (const key of verifyKeys) {
        try {
          // `algorithms` pins HS256: a token claiming "none" or an RSA algorithm is
          // rejected (the classic "algorithm confusion" attack). Issuer, audience and
          // expiry are checked by jose too.
          const { payload } = await jwtVerify(token, key, {
            algorithms: [ALGORITHM],
            issuer: ISSUER,
            audience: AUDIENCE,
          });
          const { sub, sid, demo } = payload;
          if (typeof sub !== 'string' || typeof sid !== 'string') {
            return { ok: false, reason: 'invalid' };
          }
          return { ok: true, claims: { userId: sub, sessionId: sid, demo: demo === true } };
        } catch (error) {
          if (error instanceof errors.JWTExpired) return { ok: false, reason: 'expired' };
          // Wrong key: during a rotation the token may be signed with the other one.
          if (error instanceof errors.JWSSignatureVerificationFailed) continue;
          return { ok: false, reason: 'invalid' };
        }
      }
      return { ok: false, reason: 'invalid' };
    },
  };
}

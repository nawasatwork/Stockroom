import { SignJWT, UnsecuredJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import { createAccessTokens } from './access-token.ts';

const SECRET = 'current-secret-0123456789abcdef0123456789';
const OLD_SECRET = 'previous-secret-0123456789abcdef012345678';
const claims = { userId: 'u1', sessionId: 's1', demo: false };
const key = (secret: string) => new TextEncoder().encode(secret);

describe('access tokens (ADR 0009)', () => {
  it('round-trips the user and session IDs', async () => {
    const tokens = createAccessTokens({ current: SECRET });
    expect(await tokens.verify(await tokens.sign(claims))).toEqual({ ok: true, claims });
  });

  it('says whether the session is a demo visitor’s (ADR 0030)', async () => {
    const tokens = createAccessTokens({ current: SECRET });
    const demo = { ...claims, demo: true };
    expect(await tokens.verify(await tokens.sign(demo))).toEqual({ ok: true, claims: demo });
  });

  it('expires after 10 minutes', async () => {
    const token = await new SignJWT({ sid: 's1' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('u1')
      .setIssuer('stockroom-api')
      .setAudience('stockroom-dashboard')
      .setIssuedAt(Math.floor(Date.now() / 1000) - 11 * 60)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
      .sign(key(SECRET));
    expect(await createAccessTokens({ current: SECRET }).verify(token)).toEqual({
      ok: false,
      reason: 'expired',
    });
  });

  it('rejects a token signed with another secret', async () => {
    const other = await createAccessTokens({ current: OLD_SECRET }).sign(claims);
    expect(await createAccessTokens({ current: SECRET }).verify(other)).toEqual({
      ok: false,
      reason: 'invalid',
    });
  });

  it('still accepts tokens from the previous secret during a rotation', async () => {
    const old = await createAccessTokens({ current: OLD_SECRET }).sign(claims);
    const rotated = createAccessTokens({ current: SECRET, previous: OLD_SECRET });
    expect(await rotated.verify(old)).toEqual({ ok: true, claims });
  });

  it('rejects an unsigned token (alg: none)', async () => {
    const unsigned = new UnsecuredJWT({ sid: 's1' })
      .setSubject('u1')
      .setIssuer('stockroom-api')
      .setAudience('stockroom-dashboard')
      .setExpirationTime('5m')
      .encode();
    expect((await createAccessTokens({ current: SECRET }).verify(unsigned)).ok).toBe(false);
  });

  it('rejects a token whose payload was edited', async () => {
    const tokens = createAccessTokens({ current: SECRET });
    const [header, , signature] = (await tokens.sign(claims)).split('.');
    const forged = Buffer.from(JSON.stringify({ sub: 'admin', sid: 's1' })).toString('base64url');
    expect((await tokens.verify(`${header ?? ''}.${forged}.${signature ?? ''}`)).ok).toBe(false);
  });

  it('rejects a token for another audience', async () => {
    const token = await new SignJWT({ sid: 's1' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject('u1')
      .setIssuer('stockroom-api')
      .setAudience('some-other-app')
      .setExpirationTime('5m')
      .sign(key(SECRET));
    expect((await createAccessTokens({ current: SECRET }).verify(token)).ok).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import { InvalidEnvError, parseEnv } from './env.ts';

const validEnv = {
  MONGODB_URI: 'mongodb://localhost:27017/stockroom?replicaSet=rs0',
  REDIS_URL: 'redis://localhost:6379',
  ACCESS_TOKEN_SECRET: 'a'.repeat(32),
};

const validProductionEnv = {
  ...validEnv,
  NODE_ENV: 'production',
  APP_ORIGIN: 'https://stockroom.example.com',
  MAIL_TRANSPORT: 'resend',
  RESEND_API_KEY: 're_test_not_a_real_key',
};

describe('parseEnv', () => {
  it('applies defaults for optional variables', () => {
    const env = parseEnv(validEnv);
    expect(env).toMatchObject({ NODE_ENV: 'development', PORT: 3000, LOG_LEVEL: 'info' });
  });

  it('coerces PORT from a string', () => {
    expect(parseEnv({ ...validEnv, PORT: '8080' }).PORT).toBe(8080);
  });

  it('accepts mongodb+srv (Atlas) and rediss (TLS) URLs', () => {
    const env = parseEnv({
      ...validEnv,
      MONGODB_URI: 'mongodb+srv://user:pass@cluster0.example.mongodb.net/stockroom',
      REDIS_URL: 'rediss://default:pass@redis.example.com:6380',
    });
    expect(env.MONGODB_URI).toMatch(/^mongodb\+srv:/);
  });

  it('stores APP_ORIGIN as a bare origin', () => {
    const env = parseEnv({ ...validEnv, APP_ORIGIN: 'https://shop.example.com/some/path/' });
    expect(env.APP_ORIGIN).toBe('https://shop.example.com');
  });

  it('requires an https APP_ORIGIN in production', () => {
    const error = captureError(() => parseEnv({ ...validEnv, NODE_ENV: 'production' }));
    expect(error.problems).toEqual([expect.stringMatching(/^APP_ORIGIN:/)]);
    const env = parseEnv({ ...validProductionEnv });
    expect(env.APP_ORIGIN).toBe('https://stockroom.example.com');
  });

  it('sends mail to Mailpit by default', () => {
    expect(parseEnv(validEnv)).toMatchObject({
      MAIL_TRANSPORT: 'mailpit',
      MAILPIT_URL: 'http://localhost:8025',
      MAIL_FROM: 'Stockroom <no-reply@stockroom.localhost>',
    });
  });

  it('takes image storage as all five S3 variables or none', () => {
    const s3 = {
      S3_ENDPOINT: 'https://s3.us-west-004.backblazeb2.com/',
      S3_REGION: 'us-west-004',
      S3_BUCKET: 'stockroom-images',
      S3_ACCESS_KEY_ID: 'key-id',
      S3_SECRET_ACCESS_KEY: 'not-a-real-secret',
    };
    expect(parseEnv(validEnv).S3_ENDPOINT).toBeUndefined();
    expect(parseEnv({ ...validEnv, ...s3 }).S3_ENDPOINT).toBe(
      'https://s3.us-west-004.backblazeb2.com',
    );
    const error = captureError(() =>
      parseEnv({ ...validEnv, ...s3, S3_BUCKET: undefined, S3_SECRET_ACCESS_KEY: undefined }),
    );
    expect(error.problems).toEqual([
      expect.stringMatching(/^S3_BUCKET:/),
      expect.stringMatching(/^S3_SECRET_ACCESS_KEY:/),
    ]);
    expect(error.message).not.toContain('not-a-real-secret');
  });

  it('says https:// is missing when the S3 endpoint is pasted as B2 shows it', () => {
    const s3 = {
      S3_ENDPOINT: 's3.eu-central-003.backblazeb2.com',
      S3_REGION: 'eu-central-003',
      S3_BUCKET: 'stockroom-images',
      S3_ACCESS_KEY_ID: 'key-id',
      S3_SECRET_ACCESS_KEY: 'not-a-real-secret',
    };
    expect(captureError(() => parseEnv({ ...validEnv, ...s3 })).problems).toEqual([
      expect.stringMatching(/^S3_ENDPOINT: .*https:\/\//),
    ]);
  });

  it('requires Resend in production, with its API key', () => {
    const noTransport = { ...validProductionEnv, MAIL_TRANSPORT: undefined };
    expect(captureError(() => parseEnv(noTransport)).problems).toEqual([
      expect.stringMatching(/^MAIL_TRANSPORT:/),
    ]);
    const noKey = { ...validProductionEnv, RESEND_API_KEY: undefined };
    expect(captureError(() => parseEnv(noKey)).problems).toEqual([
      expect.stringMatching(/^RESEND_API_KEY:/),
    ]);
  });

  it.each(['Stockroom <onboarding@resend.dev>', 'onboarding@resend.dev'])(
    'accepts MAIL_FROM %s',
    (from) => {
      expect(parseEnv({ ...validEnv, MAIL_FROM: from }).MAIL_FROM).toBe(from);
    },
  );

  it.each(['Stockroom', 'Stockroom <not-an-address>', 'Stockroom <a@b> extra'])(
    'rejects MAIL_FROM %s',
    (from) => {
      expect(captureError(() => parseEnv({ ...validEnv, MAIL_FROM: from })).problems).toEqual([
        expect.stringMatching(/^MAIL_FROM:/),
      ]);
    },
  );

  it.each([
    [{}, 'loopback'],
    [{ VERCEL: '1' }, 'vercel'],
    [{ VERCEL: '1', TRUST_PROXY: 'none' }, 'none'],
  ] as const)('resolves TRUST_PROXY from %o to %s', (extra, expected) => {
    expect(parseEnv({ ...validEnv, ...extra }).TRUST_PROXY).toBe(expected);
  });

  it('does not expose the VERCEL input in the config', () => {
    expect(parseEnv({ ...validEnv, VERCEL: '1' })).not.toHaveProperty('VERCEL');
  });

  it('returns a frozen object so config cannot be changed at runtime', () => {
    expect(Object.isFrozen(parseEnv(validEnv))).toBe(true);
  });

  it('lists every invalid or missing variable', () => {
    const error = captureError(() => parseEnv({ PORT: 'abc', REDIS_URL: 'http://x' }));
    const names = error.problems.map((p) => p.split(':')[0]);
    expect(names).toEqual(expect.arrayContaining(['PORT', 'MONGODB_URI', 'REDIS_URL']));
  });

  it('never includes a secret value in the error message', () => {
    const secret = 'sup3r-s3cret-password';
    const error = captureError(() =>
      parseEnv({ ...validEnv, MONGODB_URI: `postgres://admin:${secret}@db` }),
    );
    expect(error.message).not.toContain(secret);
    expect(error.message).toContain('MONGODB_URI');
  });
});

function captureError(fn: () => unknown): InvalidEnvError {
  try {
    fn();
  } catch (error) {
    if (error instanceof InvalidEnvError) return error;
    throw error;
  }
  throw new Error('Expected parseEnv to throw');
}

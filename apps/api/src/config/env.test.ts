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

  describe('image storage (optional: wrong settings turn it off, never the API)', () => {
    const s3 = {
      S3_ENDPOINT: 'https://s3.us-west-004.backblazeb2.com/',
      S3_REGION: 'us-west-004',
      S3_BUCKET: 'stockroom-images',
      S3_ACCESS_KEY_ID: 'key-id',
      S3_SECRET_ACCESS_KEY: 'not-a-real-secret',
    };

    it('is off without the S3 variables, and on with all five', () => {
      expect(parseEnv(validEnv).STORAGE).toEqual({ status: 'off' });
      expect(parseEnv({ ...validEnv, ...s3 }).STORAGE).toEqual({
        status: 'on',
        config: {
          endpoint: 'https://s3.us-west-004.backblazeb2.com',
          region: 'us-west-004',
          bucket: 'stockroom-images',
          accessKeyId: 'key-id',
          secretAccessKey: 'not-a-real-secret',
        },
      });
    });

    it('is misconfigured with only some of them, naming what is missing', () => {
      const env = parseEnv({
        ...validProductionEnv,
        ...s3,
        S3_BUCKET: undefined,
        S3_SECRET_ACCESS_KEY: undefined,
      });
      expect(env.STORAGE).toEqual({
        status: 'misconfigured',
        problems: [
          'S3_BUCKET: Required when any S3_ variable is set',
          'S3_SECRET_ACCESS_KEY: Required when any S3_ variable is set',
        ],
      });
    });

    it('is misconfigured, not fatal, with a wrong region even in production (the 2026-12-12 outage)', () => {
      const env = parseEnv({ ...validProductionEnv, ...s3, S3_REGION: 'EU Central 003' });
      expect(env.NODE_ENV).toBe('production');
      expect(env.STORAGE).toEqual({
        status: 'misconfigured',
        problems: ['S3_REGION: Must be a region like us-west-004'],
      });
      expect(JSON.stringify(env.STORAGE)).not.toContain('EU Central');
    });

    it('says https:// is missing when the endpoint is pasted as B2 shows it', () => {
      const env = parseEnv({
        ...validEnv,
        ...s3,
        S3_ENDPOINT: 's3.eu-central-003.backblazeb2.com',
      });
      expect(env.STORAGE).toEqual({
        status: 'misconfigured',
        problems: [expect.stringMatching(/^S3_ENDPOINT: .*https:\/\//)],
      });
    });

    it('never puts a secret into its problems', () => {
      const env = parseEnv({ ...validEnv, ...s3, S3_ACCESS_KEY_ID: undefined });
      expect(JSON.stringify(env.STORAGE)).not.toContain('not-a-real-secret');
    });
  });

  it('ignores spaces and line breaks around values, as pasted into a settings page', () => {
    const env = parseEnv({
      ...validEnv,
      PORT: ' 8080\n',
      S3_ENDPOINT: ' https://s3.eu-central-003.backblazeb2.com\n',
      S3_REGION: 'eu-central-003 ',
      S3_BUCKET: '\tstockroom-images',
      S3_ACCESS_KEY_ID: 'key-id\r\n',
      S3_SECRET_ACCESS_KEY: ' not-a-real-secret ',
    });
    expect(env.PORT).toBe(8080);
    expect(env.STORAGE).toMatchObject({
      status: 'on',
      config: {
        region: 'eu-central-003',
        bucket: 'stockroom-images',
        secretAccessKey: 'not-a-real-secret',
      },
    });
  });

  it('treats an empty value as not set', () => {
    expect(parseEnv({ ...validEnv, LOG_LEVEL: '  ' }).LOG_LEVEL).toBe('info');
    expect(parseEnv({ ...validEnv, S3_REGION: '' }).STORAGE).toEqual({ status: 'off' });
  });

  it('turns scheduled maintenance on with a CRON_SECRET, and only it off for a bad one', () => {
    const secret = 'x'.repeat(32);
    expect(parseEnv(validEnv).SCHEDULE).toEqual({ status: 'off' });
    expect(parseEnv({ ...validEnv, CRON_SECRET: ` ${secret}\n` }).SCHEDULE).toEqual({
      status: 'on',
      secret,
    });
    // Too short, in production: the API still starts; the problem names no value.
    const short = parseEnv({ ...validProductionEnv, CRON_SECRET: 'short-secret' });
    expect(short.SCHEDULE).toEqual({
      status: 'misconfigured',
      problems: ['CRON_SECRET: Must be at least 32 characters'],
    });
  });

  it('turns payments on with a known provider, and only them off for anything else', () => {
    expect(parseEnv(validEnv).PAYMENTS).toEqual({ status: 'off' });
    expect(parseEnv({ ...validEnv, PAYMENTS_PROVIDER: 'off' }).PAYMENTS).toEqual({
      status: 'off',
    });
    expect(parseEnv({ ...validEnv, PAYMENTS_PROVIDER: ' simulated ' }).PAYMENTS).toEqual({
      status: 'on',
      provider: 'simulated',
    });
    expect(parseEnv({ ...validProductionEnv, PAYMENTS_PROVIDER: 'paypal' }).PAYMENTS).toEqual({
      status: 'misconfigured',
      problems: ['PAYMENTS_PROVIDER: Must be "off", "simulated" or "stripe"'],
    });
  });

  it('turns Stripe on with test keys only, and names what is missing or wrong', () => {
    // Made-up values in Stripe's formats: not keys to anything.
    const key = `sk_test_${'a'.repeat(24)}`;
    const webhookSecret = `whsec_${'b'.repeat(32)}`;
    const stripe = { ...validEnv, PAYMENTS_PROVIDER: 'stripe' };
    expect(
      parseEnv({ ...stripe, STRIPE_SECRET_KEY: key, STRIPE_WEBHOOK_SECRET: webhookSecret })
        .PAYMENTS,
    ).toEqual({ status: 'on', provider: 'stripe', secretKey: key, webhookSecret });
    // A sandbox's restricted key works too.
    expect(
      parseEnv({
        ...stripe,
        STRIPE_SECRET_KEY: `rkcs_test_${'c'.repeat(24)}`,
        STRIPE_WEBHOOK_SECRET: webhookSecret,
      }).PAYMENTS.status,
    ).toBe('on');

    expect(parseEnv(stripe).PAYMENTS).toEqual({
      status: 'misconfigured',
      problems: [
        'STRIPE_SECRET_KEY: Required when PAYMENTS_PROVIDER is "stripe"',
        'STRIPE_WEBHOOK_SECRET: Required when PAYMENTS_PROVIDER is "stripe"',
      ],
    });
    const live = parseEnv({
      ...stripe,
      STRIPE_SECRET_KEY: `sk_live_${'a'.repeat(24)}`,
      STRIPE_WEBHOOK_SECRET: webhookSecret,
    });
    expect(live.PAYMENTS).toEqual({
      status: 'misconfigured',
      problems: ['STRIPE_SECRET_KEY: Must be a test key: live keys are refused'],
    });
    // The problems never contain the values.
    expect(JSON.stringify(live.PAYMENTS)).not.toContain('a'.repeat(24));
  });

  it('turns encryption on with a 32-byte key, and only it off for anything else', () => {
    const key = 'k'.repeat(43);
    expect(parseEnv(validEnv).ENCRYPTION).toEqual({ status: 'off' });
    expect(parseEnv({ ...validEnv, DATA_ENCRYPTION_KEY: `${key}\n` }).ENCRYPTION).toEqual({
      status: 'on',
      key,
      previousKey: null,
    });
    const previous = { DATA_ENCRYPTION_KEY_PREVIOUS: 'p'.repeat(43) };
    expect(
      parseEnv({ ...validEnv, DATA_ENCRYPTION_KEY: key, ...previous }).ENCRYPTION,
    ).toMatchObject({ status: 'on', previousKey: 'p'.repeat(43) });

    const short = parseEnv({ ...validProductionEnv, DATA_ENCRYPTION_KEY: 'too-short' });
    expect(short.ENCRYPTION).toEqual({
      status: 'misconfigured',
      problems: ['DATA_ENCRYPTION_KEY: Must be 32 random bytes in base64url (43 characters)'],
    });
    expect(parseEnv({ ...validEnv, ...previous }).ENCRYPTION).toEqual({
      status: 'misconfigured',
      problems: ['DATA_ENCRYPTION_KEY: Required when DATA_ENCRYPTION_KEY_PREVIOUS is set'],
    });
  });

  it('lets webhooks reach private addresses only outside production', () => {
    expect(parseEnv(validEnv).WEBHOOKS_ALLOW_PRIVATE).toBe(false);
    const on = { WEBHOOKS_ALLOW_PRIVATE: 'true' };
    expect(parseEnv({ ...validEnv, ...on }).WEBHOOKS_ALLOW_PRIVATE).toBe(true);
    expect(captureError(() => parseEnv({ ...validProductionEnv, ...on })).problems).toEqual([
      'WEBHOOKS_ALLOW_PRIVATE: Must not be on in production',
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

  it.each([
    [undefined, 'on'],
    ['', 'on'],
    ['on', 'on'],
    ['off', 'off'],
    ['OFF', 'off'],
    ['false', 'off'],
    ['of', 'misconfigured'], // counts as off: someone reached for the brake
  ])('reads LIVE_UPDATES=%s as %s, and never stops the API over it', (value, expected) => {
    expect(parseEnv({ ...validEnv, LIVE_UPDATES: value }).LIVE_UPDATES).toBe(expected);
  });

  it.each([
    [undefined, 'off'],
    ['https://abc123@o1.ingest.de.sentry.io/42', 'on'],
    ['https://o1.ingest.de.sentry.io/42', 'misconfigured'],
    ['http://abc123@o1.ingest.de.sentry.io/42', 'misconfigured'],
  ])('reads SENTRY_DSN=%s as %s, and never stops the API over it', (value, expected) => {
    expect(parseEnv({ ...validEnv, SENTRY_DSN: value }).ERROR_REPORTS.status).toBe(expected);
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

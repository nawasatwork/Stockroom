// All configuration comes from environment variables and is validated here, once, at
// startup. Nothing else in the codebase reads process.env: it imports the typed result.
import { z } from 'zod';
import type { FeatureStatus } from '@stockroom/shared';
import type { StorageSetting } from '../lib/storage.ts';

// B2's web UI shows the endpoint without a scheme ("s3.eu-central-003.backblazeb2.com"),
// so a missing https:// is the likely mistake: the message says so. Shared with
// scripts/storage-setup.ts.
export const s3EndpointSchema = z
  .url({
    protocol: /^https?$/,
    error:
      'Must be a full URL starting with https:// (e.g. https://s3.us-west-004.backblazeb2.com)',
  })
  .transform((url) => new URL(url).origin);

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),

  // Environment variables are always strings; z.coerce turns "3000" into 3000.
  PORT: z.coerce.number().int().min(1).max(65_535).default(3000),

  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  // Not z.url(): a MongoDB URI can list several hosts ("host1,host2"), which is not a
  // valid URL, so only the scheme is checked here. The driver validates the rest.
  MONGODB_URI: z
    .string()
    .regex(/^mongodb(\+srv)?:\/\//, 'Must start with mongodb:// or mongodb+srv://'),

  // rediss:// is Redis over TLS, which hosted Redis providers require.
  REDIS_URL: z.url({ protocol: /^rediss?$/, error: 'Must be a redis:// or rediss:// URL' }),

  // The dashboard's origin, as the browser sees it. Used by the CSRF check when a browser
  // sends no Sec-Fetch-Site header (ADR 0010), and later for links in emails. Stored as a
  // bare origin ("https://host"), whatever path or trailing slash was configured.
  APP_ORIGIN: z
    .url({ protocol: /^https?$/, error: 'Must be an http:// or https:// URL' })
    .default('http://localhost:5173')
    .transform((url) => new URL(url).origin),

  // Which proxy headers to believe for the client IP (ADR 0013):
  //   vercel:   Vercel overwrites X-Forwarded-For with the real client IP, so trust it.
  //   loopback: trust only a proxy on this machine (the Vite dev proxy).
  //   none:     use the TCP peer address.
  // Unset: "vercel" when running on Vercel (the platform sets VERCEL=1), else "loopback".
  TRUST_PROXY: z.enum(['vercel', 'loopback', 'none']).optional(),
  VERCEL: z.string().optional(),

  // Signs access tokens (ADR 0009). At least 32 characters of randomness; generate with
  //   node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
  // During a rotation, the old value moves to ACCESS_TOKEN_SECRET_PREVIOUS for 10 minutes
  // (one access-token lifetime), so nobody is signed out by the change.
  ACCESS_TOKEN_SECRET: z.string().min(32, 'Must be at least 32 characters'),
  ACCESS_TOKEN_SECRET_PREVIOUS: z.string().min(32, 'Must be at least 32 characters').optional(),

  // Account emails (ADR 0014). Locally they go to Mailpit's inbox (http://localhost:8025);
  // production sends through Resend's HTTP API.
  MAIL_TRANSPORT: z.enum(['mailpit', 'resend']).default('mailpit'),
  // "Name <address>" or a bare address. Resend without a verified domain only accepts
  // onboarding@resend.dev as the sender.
  MAIL_FROM: z
    .string()
    .regex(/^([^<>]*<[^<>\s@]+@[^<>\s@]+>|[^<>\s@]+@[^<>\s@]+)$/, 'Must be "Name <a@b>" or "a@b"')
    .default('Stockroom <no-reply@stockroom.localhost>'),
  MAILPIT_URL: z
    .url({ protocol: /^https?$/, error: 'Must be an http:// or https:// URL' })
    .default('http://localhost:8025'),
  // Secret. Only needed when MAIL_TRANSPORT=resend.
  RESEND_API_KEY: z.string().startsWith('re_', 'Must be a Resend API key (re_...)').optional(),

  // Development only: lets webhooks go to http:// and to this machine (ADR 0024). On a
  // server it would let any shop reach what only the server can, so production refuses it.
  WEBHOOKS_ALLOW_PRIVATE: z.stringbool().default(false),

  // Set by Vercel: which commit and environment an error report comes from.
  VERCEL_GIT_COMMIT_SHA: z.string().optional(),
  VERCEL_ENV: z.string().optional(),
});

/**
 * Product images in S3-compatible storage (ADR 0018): RustFS locally, Backblaze B2 in
 * production. All five or none. Checked apart from the rest because images are optional:
 * wrong values turn uploads off (StorageSetting), they don't stop the API.
 */
const s3Schema = z.object({
  S3_ENDPOINT: s3EndpointSchema,
  // B2: the region in the endpoint ("us-west-004"). RustFS accepts any.
  S3_REGION: z.string().regex(/^[a-z0-9-]+$/, 'Must be a region like us-west-004'),
  S3_BUCKET: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/, 'Must be a bucket name (a-z, 0-9, -)'),
  S3_ACCESS_KEY_ID: z.string().min(1),
  // Secret. Vercel's environment settings and local .env only.
  S3_SECRET_ACCESS_KEY: z.string().min(1),
});

const S3_VARIABLES = Object.keys(s3Schema.shape) as (keyof typeof s3Schema.shape)[];

/**
 * The shared secret Vercel sends to scheduled runs ("Authorization: Bearer <CRON_SECRET>").
 * Secret; generate like ACCESS_TOKEN_SECRET. Optional: without it the maintenance route is
 * off, and the work it does also happens on demand (ADR 0016).
 */
const cronSecretSchema = z.string().min(32, 'Must be at least 32 characters');

/** Scheduled maintenance: on with its secret, off (not set) or misconfigured. */
export type ScheduleSetting =
  | { status: 'off' }
  | { status: 'on'; secret: string }
  | { status: 'misconfigured'; problems: readonly string[] };

/**
 * Which payment provider takes checkout payments (ADR 0019): `off` (unset; staff mark
 * orders paid, as in M2), `simulated` (the always-on demo) or `stripe` (test mode, with
 * STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET).
 */
const paymentsProviderSchema = z.enum(['off', 'simulated', 'stripe'], {
  error: 'Must be "off", "simulated" or "stripe"',
});

/**
 * Stripe in test mode only (ADR 0019). Secret: Vercel and a git-ignored local file only.
 * Standard (sk_), restricted (rk_) or sandbox (rkcs_) keys, always a test key: a live key
 * is refused, so this project can never move real money.
 */
const stripeSchema = z.object({
  STRIPE_SECRET_KEY: z
    .string()
    .regex(/^(sk|rk|rkcs)_(test|live)_\w+$/, 'Must be a Stripe secret or restricted key')
    .refine((key) => !/^\w+?_live_/.test(key), 'Must be a test key: live keys are refused'),
  // Secret. From `stripe listen` locally, or the webhook endpoint's page in Stripe.
  STRIPE_WEBHOOK_SECRET: z
    .string()
    .regex(/^whsec_\w+$/, 'Must be a webhook signing secret (whsec_...)'),
});

/** Online payments: on with a provider, off, or misconfigured. Never stops startup. */
export type PaymentsSetting =
  | { status: 'off' }
  | { status: 'on'; provider: 'simulated' }
  | { status: 'on'; provider: 'stripe'; secretKey: string; webhookSecret: string }
  | { status: 'misconfigured'; problems: readonly string[] };

/**
 * Encrypts the secrets we store and must read back (ADR 0026): 32 random bytes, base64url.
 * Secret; generate like ACCESS_TOKEN_SECRET. To rotate, move the old key to _PREVIOUS:
 * new values use the new key, and stored ones still open.
 */
const dataKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/, 'Must be 32 random bytes in base64url (43 characters)');
const encryptionSchema = z.object({
  DATA_ENCRYPTION_KEY: dataKeySchema,
  DATA_ENCRYPTION_KEY_PREVIOUS: dataKeySchema.optional(),
});

/** Encrypting stored secrets: on with a key, off, or misconfigured. Never stops startup. */
export type EncryptionSetting =
  | { status: 'off' }
  | { status: 'on'; key: string; previousKey: string | null }
  | { status: 'misconfigured'; problems: readonly string[] };

/**
 * Where unexpected errors are reported (ADR 0031): a project's address at Sentry. Not a
 * secret: it only allows sending reports, not reading them.
 */
const sentryDsnSchema = z
  .string()
  .regex(/^https:\/\/\w+@[\w.-]+\/\d+$/, 'Must be a Sentry DSN (https://key@host/number)');

/** Error reports: on with an address, off, or misconfigured. Never stops startup. */
export type ErrorReportsSetting =
  | { status: 'off' }
  | { status: 'on'; dsn: string }
  | { status: 'misconfigured'; problems: readonly string[] };

/** The validated config. TRUST_PROXY is always resolved; VERCEL is only an input. */
export type Env = Omit<z.infer<typeof envSchema>, 'TRUST_PROXY' | 'VERCEL'> & {
  TRUST_PROXY: TrustProxy;
  /** Image storage: on, off (not configured) or misconfigured. Never stops startup. */
  STORAGE: StorageSetting;
  /** Scheduled maintenance (CRON_SECRET), the same way: never stops startup. */
  SCHEDULE: ScheduleSetting;
  /** Online payments (PAYMENTS_PROVIDER), the same way: never stops startup. */
  PAYMENTS: PaymentsSetting;
  /** Encrypting stored secrets (DATA_ENCRYPTION_KEY), the same way: never stops startup. */
  ENCRYPTION: EncryptionSetting;
  /** Error reports (SENTRY_DSN), the same way: never stops startup. */
  ERROR_REPORTS: ErrorReportsSetting;
  /** Live updates (LIVE_UPDATES): on unless turned off. Anything unclear counts as off. */
  LIVE_UPDATES: FeatureStatus;
};

export type TrustProxy = 'vercel' | 'loopback' | 'none';

/** Thrown when configuration is invalid. Its message never contains the values. */
export class InvalidEnvError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`Invalid environment configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'InvalidEnvError';
    this.problems = problems;
  }
}

/**
 * Validates `source` (normally process.env) and returns a frozen, typed config object.
 *
 * Error messages name the variable and the rule it broke, never its value, because
 * values can be secrets (a database password inside MONGODB_URI, for example) and
 * startup errors end up in logs.
 */
export function parseEnv(rawSource: Record<string, string | undefined>): Readonly<Env> {
  const source = trimmed(rawSource);
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const problems = result.error.issues.map(
      (issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`,
    );
    throw new InvalidEnvError(problems);
  }
  const { VERCEL, TRUST_PROXY, ...rest } = result.data;

  // Production must name its real dashboard origin over HTTPS. The localhost default
  // would make the CSRF fallback compare against the wrong origin.
  if (rest.NODE_ENV === 'production' && !rest.APP_ORIGIN.startsWith('https://')) {
    throw new InvalidEnvError(['APP_ORIGIN: Must be set to an https:// origin in production']);
  }
  // Production has no Mailpit: falling back to it would drop every email without a sound.
  if (rest.NODE_ENV === 'production' && rest.MAIL_TRANSPORT !== 'resend') {
    throw new InvalidEnvError(['MAIL_TRANSPORT: Must be "resend" in production']);
  }
  if (rest.NODE_ENV === 'production' && rest.WEBHOOKS_ALLOW_PRIVATE) {
    throw new InvalidEnvError(['WEBHOOKS_ALLOW_PRIVATE: Must not be on in production']);
  }
  if (rest.MAIL_TRANSPORT === 'resend' && rest.RESEND_API_KEY === undefined) {
    throw new InvalidEnvError(['RESEND_API_KEY: Required when MAIL_TRANSPORT is "resend"']);
  }

  return Object.freeze({
    ...rest,
    TRUST_PROXY: TRUST_PROXY ?? (VERCEL === '1' ? 'vercel' : 'loopback'),
    STORAGE: storageSetting(source),
    SCHEDULE: scheduleSetting(source.CRON_SECRET),
    PAYMENTS: paymentsSetting(source),
    ENCRYPTION: encryptionSetting(source),
    ERROR_REPORTS: errorReportsSetting(source.SENTRY_DSN),
    LIVE_UPDATES: liveUpdatesSetting(source.LIVE_UPDATES),
  });
}

/**
 * The emergency brake for the one feature that could use up the compute allowance
 * (ADR 0025). A typing mistake in it must not stop the API, nor leave the feature on.
 */
function liveUpdatesSetting(value: string | undefined): FeatureStatus {
  if (value === undefined) return 'on';
  const result = z.stringbool().safeParse(value);
  if (!result.success) return 'misconfigured';
  return result.data ? 'on' : 'off';
}

function encryptionSetting(source: Record<string, string | undefined>): EncryptionSetting {
  if (
    source.DATA_ENCRYPTION_KEY === undefined &&
    source.DATA_ENCRYPTION_KEY_PREVIOUS === undefined
  ) {
    return { status: 'off' };
  }
  const result = encryptionSchema.safeParse(source);
  if (!result.success) {
    // Names and rules only: the values are secrets.
    const problems = result.error.issues.map((issue) => {
      const name = issue.path.join('.');
      return source[name] === undefined
        ? `${name}: Required when DATA_ENCRYPTION_KEY_PREVIOUS is set`
        : `${name}: ${issue.message}`;
    });
    return { status: 'misconfigured', problems };
  }
  return {
    status: 'on',
    key: result.data.DATA_ENCRYPTION_KEY,
    previousKey: result.data.DATA_ENCRYPTION_KEY_PREVIOUS ?? null,
  };
}

function paymentsSetting(source: Record<string, string | undefined>): PaymentsSetting {
  const result = paymentsProviderSchema.safeParse(source.PAYMENTS_PROVIDER ?? 'off');
  if (!result.success) {
    return {
      status: 'misconfigured',
      problems: result.error.issues.map((issue) => `PAYMENTS_PROVIDER: ${issue.message}`),
    };
  }
  if (result.data === 'off') return { status: 'off' };
  if (result.data === 'simulated') return { status: 'on', provider: 'simulated' };

  const stripe = stripeSchema.safeParse(source);
  if (!stripe.success) {
    // Names and rules only: the values are secrets.
    const problems = stripe.error.issues.map((issue) => {
      const name = issue.path.join('.');
      return source[name] === undefined
        ? `${name}: Required when PAYMENTS_PROVIDER is "stripe"`
        : `${name}: ${issue.message}`;
    });
    return { status: 'misconfigured', problems };
  }
  return {
    status: 'on',
    provider: 'stripe',
    secretKey: stripe.data.STRIPE_SECRET_KEY,
    webhookSecret: stripe.data.STRIPE_WEBHOOK_SECRET,
  };
}

function errorReportsSetting(dsn: string | undefined): ErrorReportsSetting {
  if (dsn === undefined) return { status: 'off' };
  const result = sentryDsnSchema.safeParse(dsn);
  return result.success
    ? { status: 'on', dsn: result.data }
    : {
        status: 'misconfigured',
        problems: result.error.issues.map((issue) => `SENTRY_DSN: ${issue.message}`),
      };
}

function scheduleSetting(secret: string | undefined): ScheduleSetting {
  if (secret === undefined) return { status: 'off' };
  const result = cronSecretSchema.safeParse(secret);
  return result.success
    ? { status: 'on', secret: result.data }
    : {
        status: 'misconfigured',
        problems: result.error.issues.map((issue) => `CRON_SECRET: ${issue.message}`),
      };
}

/**
 * Values without surrounding spaces or line breaks, which copying into a settings page
 * easily adds and which are never meant. An empty value counts as not set.
 */
function trimmed(source: Record<string, string | undefined>): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(source).map(([name, value]) => {
      const clean = value?.trim();
      return [name, clean === '' ? undefined : clean];
    }),
  );
}

function storageSetting(source: Record<string, string | undefined>): StorageSetting {
  if (S3_VARIABLES.every((name) => source[name] === undefined)) return { status: 'off' };
  const result = s3Schema.safeParse(source);
  if (!result.success) {
    // Half a storage config is a mistake, not "images off": it is reported as such.
    const problems = result.error.issues.map((issue) => {
      const name = issue.path.join('.');
      return source[name] === undefined
        ? `${name}: Required when any S3_ variable is set`
        : `${name}: ${issue.message}`;
    });
    return { status: 'misconfigured', problems };
  }
  const s3 = result.data;
  return {
    status: 'on',
    config: {
      endpoint: s3.S3_ENDPOINT,
      region: s3.S3_REGION,
      bucket: s3.S3_BUCKET,
      accessKeyId: s3.S3_ACCESS_KEY_ID,
      secretAccessKey: s3.S3_SECRET_ACCESS_KEY,
    },
  };
}

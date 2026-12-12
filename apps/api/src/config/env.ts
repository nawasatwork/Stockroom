// All configuration comes from environment variables and is validated here, once, at
// startup. Nothing else in the codebase reads process.env: it imports the typed result.
import { z } from 'zod';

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

  // Product images in S3-compatible storage (ADR 0018): RustFS locally, Backblaze B2 in
  // production. All five or none; without them, image uploads answer 503 and everything
  // else works.
  S3_ENDPOINT: s3EndpointSchema.optional(),
  // B2: the region in the endpoint ("us-west-004"). RustFS accepts any.
  S3_REGION: z
    .string()
    .regex(/^[a-z0-9-]+$/, 'Must be a region like us-west-004')
    .optional(),
  S3_BUCKET: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/, 'Must be a bucket name (a-z, 0-9, -)')
    .optional(),
  S3_ACCESS_KEY_ID: z.string().min(1).optional(),
  // Secret. Vercel's environment settings and local .env only.
  S3_SECRET_ACCESS_KEY: z.string().min(1).optional(),
});

const S3_VARIABLES = [
  'S3_ENDPOINT',
  'S3_REGION',
  'S3_BUCKET',
  'S3_ACCESS_KEY_ID',
  'S3_SECRET_ACCESS_KEY',
] as const;

/** The validated config. TRUST_PROXY is always resolved; VERCEL is only an input. */
export type Env = Omit<z.infer<typeof envSchema>, 'TRUST_PROXY' | 'VERCEL'> & {
  TRUST_PROXY: TrustProxy;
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
export function parseEnv(source: Record<string, string | undefined>): Readonly<Env> {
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
  if (rest.MAIL_TRANSPORT === 'resend' && rest.RESEND_API_KEY === undefined) {
    throw new InvalidEnvError(['RESEND_API_KEY: Required when MAIL_TRANSPORT is "resend"']);
  }

  // Half a storage config is a mistake, not "images off".
  const missing = S3_VARIABLES.filter((name) => rest[name] === undefined);
  if (missing.length > 0 && missing.length < S3_VARIABLES.length) {
    throw new InvalidEnvError(
      missing.map((name) => `${name}: Required when any S3_ variable is set`),
    );
  }

  return Object.freeze({
    ...rest,
    TRUST_PROXY: TRUST_PROXY ?? (VERCEL === '1' ? 'vercel' : 'loopback'),
  });
}

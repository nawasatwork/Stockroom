// All configuration comes from environment variables and is validated here, once, at
// startup. Nothing else in the codebase reads process.env: it imports the typed result.
import { z } from 'zod';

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
});

export type Env = z.infer<typeof envSchema>;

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
  return Object.freeze(result.data);
}

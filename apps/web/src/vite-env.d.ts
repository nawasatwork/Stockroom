// What a build is given. Everything here ends up in public JavaScript: never a secret.
interface ImportMetaEnv {
  /** Where errors are reported (ADR 0031). Only allows sending, so it may be public. */
  readonly VITE_SENTRY_DSN?: string;
  /** Set by Vercel. */
  readonly VITE_VERCEL_GIT_COMMIT_SHA?: string;
}

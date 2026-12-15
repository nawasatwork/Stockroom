import type { AppDependencies } from '../../src/app.ts';
import { inlineJobs } from './inline-jobs.ts';
import { createMemoryMailer } from './memory-mailer.ts';
import { unlimitedRateLimitStore } from './memory-rate-limit-store.ts';

export const TEST_APP_ORIGIN = 'http://localhost:5173';

/** The config part of createApp's dependencies, as local development uses it. */
export const TEST_ACCESS_TOKEN_SECRET = 'test-access-token-secret-0123456789abcdef';

export const testAppConfig: Pick<
  AppDependencies,
  'appOrigin' | 'trustProxy' | 'accessTokenSecrets' | 'rateLimitStore' | 'jobQueue'
> = {
  appOrigin: TEST_APP_ORIGIN,
  trustProxy: 'loopback',
  accessTokenSecrets: { current: TEST_ACCESS_TOKEN_SECRET },
  // Tests about limits pass their own counting store; everything else is never limited.
  rateLimitStore: unlimitedRateLimitStore,
  // Tests about email pass inlineJobs() with their own memory mailer and read what it holds.
  jobQueue: inlineJobs({ mailer: createMemoryMailer() }),
};

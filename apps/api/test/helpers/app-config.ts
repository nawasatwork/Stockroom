import type { AppDependencies } from '../../src/app.ts';

export const TEST_APP_ORIGIN = 'http://localhost:5173';

/** The config part of createApp's dependencies, as local development uses it. */
export const testAppConfig: Pick<AppDependencies, 'appOrigin' | 'trustProxy'> = {
  appOrigin: TEST_APP_ORIGIN,
  trustProxy: 'loopback',
};

// End-to-end tests: a real browser against the real API and dashboard, with MongoDB,
// Redis, Mailpit and RustFS from docker-compose.yml. Run with `pnpm e2e` (after `pnpm infra:up`).
//
// Everything runs on its own ports and its own database, so a `pnpm dev` session and its
// data are never touched: API on 3100, dashboard on 5174, MongoDB database stockroom-e2e,
// Redis database 1, bucket stockroom-e2e. Emails go to the same Mailpit; each test uses
// fresh addresses.
import { randomBytes } from 'node:crypto';
import { defineConfig, devices } from '@playwright/test';

const API_PORT = 3100;
const WEB_PORT = 5174;
const WEB_URL = `http://localhost:${WEB_PORT}`;
const CI = Boolean(process.env.CI);

export default defineConfig({
  testDir: './tests',
  // A stray test.only must not silently skip the rest of the suite in CI.
  forbidOnly: CI,
  // No retries: a test that passes on the second try is a bug we want to see.
  retries: 0,
  // Locally Playwright picks the number of workers; CI runners have few cores.
  ...(CI ? { workers: 2 } : {}),
  reporter: CI ? [['list'], ['html', { open: 'never' }]] : [['list']],
  use: {
    baseURL: WEB_URL,
    // On failure, keep a trace (every step, DOM snapshot and request) to replay with
    // `pnpm exec playwright show-trace`; CI uploads it with the HTML report.
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],

  // Started before the tests and stopped after them. Never reused: an already-running
  // server could be older code, or the dev API with the dev database.
  webServer: [
    {
      name: 'api',
      cwd: '../apps/api',
      // The bucket and its CORS rules first (safe to repeat), then the public demo (rebuilt
      // on every run, demo.spec.ts), then the API.
      command: `node scripts/storage-setup.ts --create-bucket --origins ${WEB_URL} && node scripts/seed-demo.ts && node src/server.ts`,
      url: `http://localhost:${API_PORT}/api/health`,
      reuseExistingServer: false,
      env: {
        NODE_ENV: 'development',
        PORT: String(API_PORT),
        LOG_LEVEL: 'warn',
        MONGODB_URI: 'mongodb://localhost:27017/stockroom-e2e?replicaSet=rs0',
        REDIS_URL: 'redis://localhost:6379/1',
        APP_ORIGIN: WEB_URL,
        // Trust X-Forwarded-For only from the dashboard's dev proxy on this machine.
        // Each test sends its own made-up client address (support/test.ts).
        TRUST_PROXY: 'loopback',
        // New random secrets per run: nothing to configure, nothing to leak.
        ACCESS_TOKEN_SECRET: randomBytes(32).toString('base64url'),
        DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64url'),
        // For the demo's three private accounts, which no test signs in to.
        DEMO_PASSWORD: randomBytes(18).toString('base64url'),
        // Webhooks go to a server inside the test (webhooks.spec.ts).
        WEBHOOKS_ALLOW_PRIVATE: 'true',
        MAIL_TRANSPORT: 'mailpit',
        MAILPIT_URL: process.env.MAILPIT_URL ?? 'http://localhost:8025',
        // RustFS's local-only default credentials (docker-compose.yml): not secrets.
        S3_ENDPOINT: 'http://localhost:9000',
        S3_REGION: 'us-east-1',
        S3_BUCKET: 'stockroom-e2e',
        S3_ACCESS_KEY_ID: 'rustfsadmin',
        S3_SECRET_ACCESS_KEY: 'rustfsadmin',
        // As in production: checkout pays on the demo payment page (ADR 0019).
        PAYMENTS_PROVIDER: 'simulated',
      },
    },
    {
      name: 'web',
      cwd: '../apps/web',
      // Vite's own script, not `pnpm exec`: works wherever node does, Windows included.
      command: `node node_modules/vite/bin/vite.js --port ${WEB_PORT} --strictPort`,
      url: WEB_URL,
      reuseExistingServer: false,
      env: {
        STOCKROOM_API_URL: `http://localhost:${API_PORT}`,
        // Nobody is there: error-reports.spec.ts answers for it inside the browser.
        VITE_SENTRY_DSN: 'https://publickey@sentry.example/1',
      },
    },
  ],
});

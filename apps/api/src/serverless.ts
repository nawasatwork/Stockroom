// Production entry: the API as a Vercel Function (ADR 0008).
//
// This module runs once per function instance ("cold start"). With Fluid compute an
// instance then serves many requests, often several at the same time, so everything
// created here (logger, Redis client, MongoDB connection) is shared and reused.
//
// Differences from src/server.ts (the long-running server used locally):
//   - no listen(): Vercel calls the exported app for each request
//   - no startup phase: connections open on the first request that needs them
//   - no signal handling: the platform owns the instance's lifecycle
import { attachDatabasePool } from '@vercel/functions';
import mongoose from 'mongoose';
import { createApp } from './app.ts';
import { parseEnv } from './config/env.ts';
import { connectMongo, mongoReadinessCheck, SERVERLESS_POOL } from './db/mongo.ts';
import { createRedis, redisReadinessCheck } from './db/redis.ts';
import { createMailer, mailerConfigFromEnv } from './modules/mail/mailer.ts';
import { createJobHandlers } from './modules/jobs/handlers.ts';
import { createJobRunner } from './modules/jobs/runner.ts';
import { createVercelQueue } from './modules/jobs/vercel-queue.ts';
import { liveUpdatesFromSetting } from './modules/live/live-updates.ts';
import { cronSecretFromSetting } from './modules/maintenance/maintenance.routes.ts';
import { paymentsFromSetting } from './modules/payments/payments.service.ts';
import { createRedisRateLimitStore } from './modules/rate-limit/store.ts';
import { createWebhookSender } from './modules/webhooks/sender.ts';
import { errorReportsFromSetting } from './lib/error-reports.ts';
import { createLogger } from './lib/logger.ts';
import { secretBoxFromSetting } from './lib/secret-box.ts';
import { storageFromSetting } from './lib/storage.ts';

// Invalid config throws here, so the deployment fails loudly on its first request
// instead of half-working. The error names the variables, never their values. Optional
// features (image storage) are the exception: wrong settings turn only them off.
const env = parseEnv(process.env);
const errorReports = errorReportsFromSetting(env);
const logger = createLogger({
  level: env.LOG_LEVEL,
  pretty: false,
  onErrorLogged: errorReports?.onErrorLogged,
});
if (env.ERROR_REPORTS.status === 'misconfigured') {
  logger.error(
    { problems: env.ERROR_REPORTS.problems },
    'Error reports are off until this is fixed',
  );
}

// Product images (ADR 0018). Missing or wrong S3 settings turn image uploads off (with an
// error in the log for wrong ones); everything else works.
const storage = storageFromSetting(env.STORAGE, logger);

// Encrypts the secrets we store and must read back (ADR 0026). Optional, the same way.
const secretBox = secretBoxFromSetting(env.ENCRYPTION, logger);
const webhookSender = createWebhookSender({ allowPrivate: env.WEBHOOKS_ALLOW_PRIVATE });
const redis = createRedis(env.REDIS_URL, logger);
const rateLimitStore = createRedisRateLimitStore(redis);

let connecting: Promise<void> | undefined;

/**
 * Connects MongoDB and Redis once per instance. Concurrent first requests share the same
 * in-flight attempt instead of each opening connections. If the attempt fails, it is
 * forgotten so the next request tries again.
 */
function ensureConnected(): Promise<void> {
  connecting ??= Promise.all([
    connectMongo(env.MONGODB_URI, logger, SERVERLESS_POOL).then((connection) => {
      attachDatabasePool(connection.getClient());
    }),
    redis.connect(),
  ]).then(
    () => undefined,
    (error: unknown) => {
      connecting = undefined;
      redis.disconnect(); // reset the client so the retry can call connect() again
      throw error;
    },
  );
  return connecting;
}

// Background jobs (ADR 0022): the app rings through Vercel Queues, which calls the second
// function, api/jobs.js, with the job's id.
const vercelQueue = createVercelQueue();
const runner = createJobRunner({
  queue: vercelQueue.queue,
  logger,
  handlers: createJobHandlers({
    queue: vercelQueue.queue,
    secretBox,
    webhookSender,
    storage,
    mailer: createMailer(mailerConfigFromEnv(env)),
    appOrigin: env.APP_ORIGIN,
    rateLimitStore,
  }),
});

export const jobsConsumer = vercelQueue.consumer(async (jobId) => {
  await ensureConnected();
  await runner.run(jobId);
});

export const app = createApp({
  appOrigin: env.APP_ORIGIN,
  trustProxy: env.TRUST_PROXY,
  rateLimitStore,
  jobQueue: vercelQueue.queue,
  storage,
  secretBox,
  webhookSender,
  // The live order feed (ADR 0025): LIVE_UPDATES=off turns it off.
  liveUpdates: liveUpdatesFromSetting(env.LIVE_UPDATES, logger),
  // The Vercel Schedule's shared secret (vercel.json "schedules", DEPLOYMENT.md).
  cronSecret: cronSecretFromSetting(env.SCHEDULE, logger),
  // Online payments (ADR 0019): `simulated` in production, so the demo always works.
  paymentProvider: paymentsFromSetting(env.PAYMENTS, { appOrigin: env.APP_ORIGIN, logger }),
  features: {
    images: env.STORAGE.status,
    schedule: env.SCHEDULE.status,
    payments: env.PAYMENTS.status,
    encryption: env.ENCRYPTION.status,
    errorReports: env.ERROR_REPORTS.status,
    liveUpdates: env.LIVE_UPDATES,
  },
  accessTokenSecrets: {
    current: env.ACCESS_TOKEN_SECRET,
    previous: env.ACCESS_TOKEN_SECRET_PREVIOUS,
  },
  logger,
  readinessChecks: [mongoReadinessCheck(mongoose.connection), redisReadinessCheck(redis)],
  ensureConnected,
});

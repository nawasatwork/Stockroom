// Entry point: validate config → connect dependencies → listen → shut down gracefully.
import { createServer } from 'node:http';
import { createApp } from './app.ts';
import { InvalidEnvError, parseEnv, type Env } from './config/env.ts';
import { connectMongo, disconnectMongo, mongoReadinessCheck } from './db/mongo.ts';
import { createRedis, redisReadinessCheck } from './db/redis.ts';
import { createMailer, mailerConfigFromEnv } from './modules/mail/mailer.ts';
import { createJobHandlers } from './modules/jobs/handlers.ts';
import { createPollingWorker } from './modules/jobs/queue.ts';
import { createJobRunner } from './modules/jobs/runner.ts';
import { liveUpdatesFromSetting } from './modules/live/live-updates.ts';
import { cronSecretFromSetting } from './modules/maintenance/maintenance.routes.ts';
import { paymentsFromSetting } from './modules/payments/payments.service.ts';
import { createRedisRateLimitStore } from './modules/rate-limit/store.ts';
import { createWebhookSender } from './modules/webhooks/sender.ts';
import { errorReportsFromSetting } from './lib/error-reports.ts';
import { createLogger } from './lib/logger.ts';
import { secretBoxFromSetting } from './lib/secret-box.ts';
import { storageFromSetting } from './lib/storage.ts';
import { createShutdown } from './lib/shutdown.ts';

const SHUTDOWN_TIMEOUT_MS = 10_000;

function loadEnvOrExit(): Readonly<Env> {
  try {
    return parseEnv(process.env);
  } catch (error) {
    if (error instanceof InvalidEnvError) {
      // No logger exists yet (its level comes from config), so write to stderr directly.
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }
}

const env = loadEnvOrExit();
const errorReports = errorReportsFromSetting(env);
const logger = createLogger({
  level: env.LOG_LEVEL,
  pretty: env.NODE_ENV === 'development',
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

// After an unexpected exception the process state is unknown. Log it and exit; the
// platform restarts a clean process. Continuing would risk corrupt or inconsistent work.
process.on('uncaughtException', (error) => {
  logger.fatal({ err: error }, 'Uncaught exception');
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  logger.fatal({ err: reason }, 'Unhandled promise rejection');
  process.exit(1);
});

try {
  const mongo = await connectMongo(env.MONGODB_URI, logger);
  const redis = createRedis(env.REDIS_URL, logger);
  await redis.connect();

  const rateLimitStore = createRedisRateLimitStore(redis);

  // Background jobs run in this process (ADR 0022).
  const worker = createPollingWorker({ logger });
  worker.start(
    createJobRunner({
      queue: worker.queue,
      logger,
      handlers: createJobHandlers({
        queue: worker.queue,
        secretBox,
        webhookSender,
        storage,
        mailer: createMailer(mailerConfigFromEnv(env)),
        appOrigin: env.APP_ORIGIN,
        rateLimitStore,
      }),
    }),
  );

  // The live order feed (ADR 0025): LIVE_UPDATES=off turns it off.
  const liveUpdates = liveUpdatesFromSetting(env.LIVE_UPDATES, logger);

  const server = createServer();
  const { shutdown, readinessCheck: lifecycleCheck } = createShutdown({
    server,
    logger,
    endStreams: () => liveUpdates?.close(),
    closers: [
      { name: 'jobs', close: () => worker.stop() },
      { name: 'mongo', close: disconnectMongo },
      { name: 'redis', close: () => redis.quit() },
    ],
    timeoutMs: SHUTDOWN_TIMEOUT_MS,
    exit: (code) => process.exit(code),
  });

  const app = createApp({
    appOrigin: env.APP_ORIGIN,
    trustProxy: env.TRUST_PROXY,
    rateLimitStore,
    jobQueue: worker.queue,
    storage,
    secretBox,
    webhookSender,
    liveUpdates,
    // Locally there is no scheduler: with CRON_SECRET set, the route can be called by hand.
    cronSecret: cronSecretFromSetting(env.SCHEDULE, logger),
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
    readinessChecks: [lifecycleCheck, mongoReadinessCheck(mongo), redisReadinessCheck(redis)],
  });
  server.on('request', app);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject); // e.g. EADDRINUSE: the port is taken
    server.listen(env.PORT, resolve);
  });
  logger.info({ port: env.PORT, env: env.NODE_ENV }, 'API listening');

  // SIGTERM: sent by hosting platforms on deploy/stop. SIGINT: Ctrl+C in a terminal.
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => void shutdown(signal));
  }
} catch (error) {
  logger.fatal({ err: error }, 'Startup failed');
  process.exit(1);
}

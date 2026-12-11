// Entry point: validate config → connect dependencies → listen → shut down gracefully.
import { createServer } from 'node:http';
import { createApp } from './app.ts';
import { InvalidEnvError, parseEnv, type Env } from './config/env.ts';
import { connectMongo, disconnectMongo, mongoReadinessCheck } from './db/mongo.ts';
import { createRedis, redisReadinessCheck } from './db/redis.ts';
import { createMailer, mailerConfigFromEnv } from './modules/mail/mailer.ts';
import { createRedisRateLimitStore } from './modules/rate-limit/store.ts';
import { createLogger } from './lib/logger.ts';
import { createS3Storage, s3ConfigFromEnv } from './lib/storage.ts';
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
const logger = createLogger({ level: env.LOG_LEVEL, pretty: env.NODE_ENV === 'development' });

// Product images (ADR 0018). Without the S3 settings everything but image uploads works.
const s3 = s3ConfigFromEnv(env);
if (s3 === null) logger.warn('S3_* not set: image uploads are off');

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

  const server = createServer();
  const { shutdown, readinessCheck: lifecycleCheck } = createShutdown({
    server,
    logger,
    closers: [
      { name: 'mongo', close: disconnectMongo },
      { name: 'redis', close: () => redis.quit() },
    ],
    timeoutMs: SHUTDOWN_TIMEOUT_MS,
    exit: (code) => process.exit(code),
  });

  const app = createApp({
    appOrigin: env.APP_ORIGIN,
    trustProxy: env.TRUST_PROXY,
    rateLimitStore: createRedisRateLimitStore(redis),
    mailer: createMailer(mailerConfigFromEnv(env)),
    storage: s3 === null ? null : createS3Storage(s3),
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

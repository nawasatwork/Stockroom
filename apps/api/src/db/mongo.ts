import mongoose from 'mongoose';
import type { Logger } from 'pino';
import type { ReadinessCheck } from '../modules/health/health.routes.ts';

// Query filters may only use fields defined in the schema; unknown fields are dropped
// instead of being sent to MongoDB. One layer of defence against NoSQL injection
// (e.g. a client sending { "$where": ... } or a field the code never meant to filter on).
mongoose.set('strictQuery', true);

/** At startup, give up if no server answers within this time, instead of hanging. */
const SERVER_SELECTION_TIMEOUT_MS = 5000;

/** Connections whose lifecycle events are already being logged. */
const observed = new WeakSet<mongoose.Connection>();

/**
 * Connects the default Mongoose connection and logs its lifecycle events.
 * Safe to call again after a failed attempt (serverless retries on the next request):
 * event listeners are attached only once.
 */
/**
 * Pool settings for Vercel Functions. Each function instance has its own pool, and a
 * frozen instance keeps its sockets open, so the default (up to 100 per instance, never
 * closed while idle) let a few dozen instances near the free cluster's 500 connections.
 * Idle connections now close after a few seconds, and `attachDatabasePool` keeps the
 * instance awake that long, so they close before it is frozen.
 */
export const SERVERLESS_POOL = { maxPoolSize: 10, minPoolSize: 0, maxIdleTimeMS: 5000 } as const;

export async function connectMongo(
  uri: string,
  logger: Logger,
  pool: mongoose.ConnectOptions = {},
): Promise<mongoose.Connection> {
  const { connection } = mongoose;
  const log = logger.child({ component: 'mongo' });

  if (!observed.has(connection)) {
    observed.add(connection);
    connection.on('disconnected', () => {
      log.warn('MongoDB disconnected');
    });
    connection.on('reconnected', () => {
      log.info('MongoDB reconnected');
    });
    connection.on('error', (error: unknown) => {
      log.error({ err: error }, 'MongoDB connection error');
    });
  }

  await mongoose.connect(uri, { serverSelectionTimeoutMS: SERVER_SELECTION_TIMEOUT_MS, ...pool });
  // Log host and database, never the URI: it contains the password in production.
  log.info({ host: connection.host, db: connection.name }, 'MongoDB connected');
  return connection;
}

export async function disconnectMongo(): Promise<void> {
  await mongoose.disconnect();
}

export function mongoReadinessCheck(connection: mongoose.Connection): ReadinessCheck {
  return {
    name: 'mongo',
    check: async () => {
      // readyState 1 = connected. Anything else (connecting, disconnected) is not ready.
      if (connection.readyState !== mongoose.ConnectionStates.connected || !connection.db) {
        throw new Error(`MongoDB not connected (readyState ${connection.readyState})`);
      }
      await connection.db.admin().ping();
    },
  };
}

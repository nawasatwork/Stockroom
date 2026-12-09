// Builds the Express application without starting a server. Tests call createApp()
// directly through supertest. Two entry points use it:
//   - src/server.ts: long-running server (local development), connects before listening
//   - src/serverless.ts: Vercel Function (production), connects on first request (ADR 0008)
import express, { type Express, type RequestHandler } from 'express';
import type { Logger } from 'pino';
import { ErrorCode } from '@stockroom/shared';
import { AppError } from './lib/errors.ts';
import { errorHandler, notFoundHandler } from './middleware/error-handler.ts';
import { requestContext, requestLogging } from './middleware/request-logging.ts';
import { healthRouter, type ReadinessCheck } from './modules/health/health.routes.ts';

export interface AppDependencies {
  logger: Logger;
  readinessChecks: readonly ReadinessCheck[];
  /**
   * Opens database connections if they aren't open yet; resolves once they are.
   * Serverless only: a function has no startup phase, so the first request connects
   * and later requests on the same instance reuse the connections.
   */
  ensureConnected?: () => Promise<void>;
}

/** Largest JSON body accepted. Bigger bodies get 413 before any route code runs. */
export const JSON_BODY_LIMIT = '100kb';

export function createApp({ logger, readinessChecks, ensureConnected }: AppDependencies): Express {
  const app = express();

  // Don't advertise the framework ("X-Powered-By: Express") to attackers.
  app.disable('x-powered-by');

  // Order matters: each middleware runs in the order it is registered.
  app.use(requestLogging(logger)); // 1. request ID + req.log + one log line per response
  app.use(requestContext); //          2. make them available via AsyncLocalStorage
  app.use(express.json({ limit: JSON_BODY_LIMIT })); // 3. parse JSON bodies, with a size cap

  // API responses are per-user and change constantly: no browser, proxy or CDN may store
  // them. Matters in production, where Vercel's proxy honours upstream cache headers.
  app.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  if (ensureConnected) app.use(connectFirst(ensureConnected));

  // 4. Routes. Everything lives under /api: one prefix for the Vite dev proxy and the
  //    Vercel rewrite (ADR 0005).
  app.use('/api', healthRouter(readinessChecks));

  app.use(notFoundHandler); // 5. nothing matched
  app.use(errorHandler); //    6. every error becomes a Problem Details response

  return app;
}

/** Paths that must answer without any database: liveness only. */
const NO_CONNECTION_NEEDED = new Set(['/api/health']);

/**
 * Waits for the database connections before the request reaches a route. If they can't
 * be opened, the client gets 503 (and the next request tries again).
 */
function connectFirst(ensureConnected: () => Promise<void>): RequestHandler {
  return async (req, _res, next) => {
    if (NO_CONNECTION_NEEDED.has(req.path)) {
      next();
      return;
    }
    try {
      await ensureConnected();
    } catch (error) {
      next(
        new AppError(503, ErrorCode.SERVICE_UNAVAILABLE, 'Service unavailable', {
          detail: 'Dependencies unavailable. Try again shortly.',
          cause: error,
        }),
      );
      return;
    }
    next();
  };
}

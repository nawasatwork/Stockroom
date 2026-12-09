// Builds the Express application without starting a server. Tests call createApp()
// directly through supertest; src/server.ts adds the network listener and lifecycle.
import express, { type Express } from 'express';
import type { Logger } from 'pino';
import { errorHandler, notFoundHandler } from './middleware/error-handler.ts';
import { requestContext, requestLogging } from './middleware/request-logging.ts';
import { healthRouter, type ReadinessCheck } from './modules/health/health.routes.ts';

export interface AppDependencies {
  logger: Logger;
  readinessChecks: readonly ReadinessCheck[];
}

/** Largest JSON body accepted. Bigger bodies get 413 before any route code runs. */
export const JSON_BODY_LIMIT = '100kb';

export function createApp({ logger, readinessChecks }: AppDependencies): Express {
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

  // 4. Routes. Everything lives under /api: one prefix for the Vite dev proxy and the
  //    Vercel rewrite (ADR 0005).
  app.use('/api', healthRouter(readinessChecks));

  app.use(notFoundHandler); // 5. nothing matched
  app.use(errorHandler); //    6. every error becomes a Problem Details response

  return app;
}

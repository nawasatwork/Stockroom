// Builds the Express application without starting a server. Tests call createApp()
// directly through supertest. Two entry points use it:
//   - src/server.ts: long-running server (local development), connects before listening
//   - src/serverless.ts: Vercel Function (production), connects on first request (ADR 0008)
import express, { type Express, type RequestHandler } from 'express';
import type { Logger } from 'pino';
import { ErrorCode, type FeatureStatus } from '@stockroom/shared';
import type { TrustProxy } from './config/env.ts';
import { AppError } from './lib/errors.ts';
import { errorHandler, notFoundHandler } from './middleware/error-handler.ts';
import { requestContext, requestLogging } from './middleware/request-logging.ts';
import { csrfProtection, requireJsonBody, securityHeaders } from './middleware/security.ts';
import type { AccessTokenSecrets } from './modules/auth/access-token.ts';
import { createAccessTokens } from './modules/auth/access-token.ts';
import { authRouter } from './modules/auth/auth.routes.ts';
import { demoReadOnly } from './modules/auth/demo-read-only.ts';
import { sessionsRouter } from './modules/auth/sessions.routes.ts';
import { orgsRouter } from './modules/orgs/orgs.routes.ts';
import { publicApiRouter } from './modules/public-api/public-api.routes.ts';
import { shopRouter } from './modules/shop/shop.routes.ts';
import { maintenanceRouter } from './modules/maintenance/maintenance.routes.ts';
import { createLiveUpdates, type LiveUpdates } from './modules/live/live-updates.ts';
import { createJobs } from './modules/jobs/jobs.service.ts';
import type { JobQueue } from './modules/jobs/queue.ts';
import type { SecretBox } from './lib/secret-box.ts';
import type { ObjectStorage } from './lib/storage.ts';
import type { PaymentProvider } from './modules/payments/provider.ts';
import type { StripeProvider } from './modules/payments/stripe/stripe-provider.ts';
import {
  STRIPE_WEBHOOK_PATH,
  stripeWebhookRouter,
} from './modules/payments/stripe/stripe.routes.ts';
import type { RateLimitStore } from './modules/rate-limit/store.ts';
import { createWebhookSender, type WebhookSender } from './modules/webhooks/sender.ts';
import { healthRouter, type ReadinessCheck } from './modules/health/health.routes.ts';

export interface AppDependencies {
  logger: Logger;
  /** The dashboard's origin (APP_ORIGIN), for the CSRF fallback check. */
  appOrigin: string;
  /** Which proxy headers to believe for the client IP (TRUST_PROXY, ADR 0013). */
  trustProxy: TrustProxy;
  /** Signing secrets for access tokens (ACCESS_TOKEN_SECRET, ADR 0009). */
  accessTokenSecrets: AccessTokenSecrets;
  /** Shared counters for rate limits and login lockout (Redis, ADR 0013). */
  rateLimitStore: RateLimitStore;
  /** Wakes a worker for a background job, such as sending an email (ADR 0022). */
  jobQueue: JobQueue;
  /** Product images: RustFS locally, Backblaze B2 in production (ADR 0018); null if not configured. */
  storage?: ObjectStorage | null;
  /** CRON_SECRET for the scheduled maintenance route; null or absent turns the route off. */
  cronSecret?: string | null;
  /** Online payment at checkout (PAYMENTS_PROVIDER, ADR 0019); null or absent: off. */
  paymentProvider?: PaymentProvider | null;
  /** Encrypts stored secrets (DATA_ENCRYPTION_KEY, ADR 0026); null or absent: off. */
  secretBox?: SecretBox | null;
  /** Checks and calls the shops' webhook endpoints (ADR 0024). */
  webhookSender?: WebhookSender;
  /** The live order feed (LIVE_UPDATES, ADR 0025); null turns it off. */
  liveUpdates?: LiveUpdates | null;
  readinessChecks: readonly ReadinessCheck[];
  /** Optional features, reported on /api/ready ({ images: 'on' }); never make it fail. */
  features?: Readonly<Record<string, FeatureStatus>>;
  /**
   * Opens database connections if they aren't open yet; resolves once they are.
   * Serverless only: a function has no startup phase, so the first request connects
   * and later requests on the same instance reuse the connections.
   */
  ensureConnected?: () => Promise<void>;
}

/**
 * Express's `trust proxy` value for each TRUST_PROXY mode.
 * - vercel: `true` = take the first X-Forwarded-For address. Safe only because Vercel
 *   overwrites that header with the real client IP (verified 2026-12-10, ADR 0013).
 * - loopback: trust X-Forwarded-For only when the request comes from this machine (the
 *   Vite dev proxy). From anywhere else the header is ignored.
 * - none: ignore X-Forwarded-For; req.ip is the TCP peer.
 */
const TRUST_PROXY_SETTING: Record<TrustProxy, boolean | string> = {
  vercel: true,
  loopback: 'loopback',
  none: false,
};

/** Largest JSON body accepted. Bigger bodies get 413 before any route code runs. */
export const JSON_BODY_LIMIT = '100kb';

export function createApp({
  logger,
  appOrigin,
  trustProxy,
  accessTokenSecrets,
  rateLimitStore,
  jobQueue,
  storage = null,
  cronSecret = null,
  paymentProvider = null,
  secretBox = null,
  webhookSender = createWebhookSender(),
  liveUpdates = createLiveUpdates(),
  readinessChecks,
  features = {},
  ensureConnected,
}: AppDependencies): Express {
  const app = express();
  const jobs = createJobs(jobQueue);

  // Don't advertise the framework ("X-Powered-By: Express") to attackers.
  app.disable('x-powered-by');

  // Decides what req.ip is. Must be set before anything reads it (logging, rate limits).
  app.set('trust proxy', TRUST_PROXY_SETTING[trustProxy]);

  // Order matters: each middleware runs in the order it is registered.
  app.use(requestLogging(logger)); // 1. request ID + req.log + one log line per response
  app.use(requestContext(jobs.ring)); // 2. make them available via AsyncLocalStorage
  app.use(securityHeaders); //         3. no-store, nosniff, CSP on every response
  app.use(csrfProtection(appOrigin)); // 4. reject cross-site state changes (ADR 0010)
  app.use(requireJsonBody); //         5. bodies must be JSON...
  // ...parsed here, with a size cap. Not for Stripe's webhook: its signature covers the raw
  // bytes, which its route reads itself (ADR 0020).
  app.use(skipFor(STRIPE_WEBHOOK_PATH, express.json({ limit: JSON_BODY_LIMIT })));

  if (ensureConnected) app.use(connectFirst(ensureConnected));

  // 6. Routes. Everything lives under /api: one prefix for the Vite dev proxy and the
  //    Vercel rewrite (ADR 0005).
  app.use('/api', healthRouter(readinessChecks, features));
  // For other programs, with an API key instead of cookies (ADR 0029).
  app.use('/api', publicApiRouter(rateLimitStore, { storage, paymentProvider }));
  // Routes that never look at a session: customers, the scheduler, Stripe.
  app.use('/api', shopRouter({ rateLimitStore, storage, paymentProvider, secretBox, appOrigin }));
  app.use('/api', maintenanceRouter({ cronSecret, storage, paymentProvider, jobQueue }));
  if (paymentProvider?.name === 'stripe') {
    app.use('/api', stripeWebhookRouter(paymentProvider as StripeProvider));
  }

  // The dashboard's routes, which go by its cookies. A demo visitor only reads (ADR 0030).
  const accessTokens = createAccessTokens(accessTokenSecrets);
  app.use(demoReadOnly(accessTokens));
  app.use('/api', authRouter({ accessTokens, rateLimitStore, jobs }));
  app.use('/api', sessionsRouter(accessTokens));
  app.use(
    '/api',
    orgsRouter({
      accessTokens,
      rateLimitStore,
      jobs,
      storage,
      paymentProvider,
      secretBox,
      webhookSender,
      liveUpdates,
    }),
  );

  app.use(notFoundHandler); // 7. nothing matched
  app.use(errorHandler); //    8. every error becomes a Problem Details response

  return app;
}

/** Runs `middleware` for every path except `path`. */
function skipFor(path: string, middleware: RequestHandler): RequestHandler {
  return (req, res, next) => {
    if (req.path === path) {
      next();
      return;
    }
    middleware(req, res, next);
  };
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

// Liveness and readiness. Two endpoints because they answer different questions;
// see docs/design/m0-foundation.md, "Health and readiness".
import type { FeatureStatus, HealthResponse, ReadyResponse } from '@stockroom/shared';
import { Router } from 'express';
import { serviceUnavailableError } from '../../lib/errors.ts';
import { getRequestContext } from '../../lib/request-context.ts';

/** A dependency the API needs in order to serve traffic, e.g. MongoDB or Redis. */
export interface ReadinessCheck {
  name: string;
  /** Resolves if the dependency is usable; rejects (or hangs) if not. */
  check: () => Promise<unknown>;
}

/** A dependency that has not answered within this time counts as down. */
export const READINESS_TIMEOUT_MS = 2000;

/**
 * `features` are optional parts of the API (image storage): reported on /ready, but never
 * a reason to be unready.
 */
export function healthRouter(
  checks: readonly ReadinessCheck[],
  features: Readonly<Record<string, FeatureStatus>> = {},
): Router {
  const router = Router();

  // Liveness: is the process alive and able to answer? Never checks dependencies:
  // restarting the API would not fix a database outage.
  router.get('/health', (_req, res) => {
    res.json({ status: 'ok' } satisfies HealthResponse);
  });

  // Readiness: can this instance serve real requests right now?
  router.get('/ready', async (_req, res) => {
    const results = await Promise.all(
      checks.map(async ({ name, check }) => {
        try {
          await withTimeout(check(), READINESS_TIMEOUT_MS);
          return { name, up: true as const };
        } catch (error) {
          return { name, up: false as const, error };
        }
      }),
    );

    const down = results.filter((result) => !result.up);
    if (down.length > 0) {
      // Details (which may include hostnames) go to the logs, not to the response.
      getRequestContext()?.log.warn(
        { checks: down.map(({ name, error }) => ({ name, error })) },
        'Readiness check failed',
      );
      throw serviceUnavailableError(`Unavailable: ${down.map((r) => r.name).join(', ')}`);
    }

    const body: ReadyResponse = {
      status: 'ready',
      checks: Object.fromEntries(results.map((r) => [r.name, 'up' as const])),
      ...(Object.keys(features).length === 0 ? {} : { features: { ...features } }),
    };
    res.json(body);
  });

  return router;
}

/** Rejects if `promise` has not settled within `ms`. Clears its timer either way. */
async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Timed out after ${ms} ms`));
    }, ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

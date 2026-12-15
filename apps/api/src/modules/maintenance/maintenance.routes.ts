// GET /api/cron/maintenance: called by a Vercel Schedule every 15 minutes (DEPLOYMENT.md).
//
// Vercel sends "Authorization: Bearer <CRON_SECRET>" with every scheduled run. Without a
// configured secret the route answers 404, as if it didn't exist; with a wrong or missing
// header, 401. It is a GET because that is what the schedule sends; it changes only
// what is already overdue, and the CSRF check doesn't apply (no cookies are involved).
import { createHash, timingSafeEqual } from 'node:crypto';
import { ErrorCode } from '@stockroom/shared';
import { Router } from 'express';
import type { ScheduleSetting } from '../../config/env.ts';
import { AppError, notFoundError } from '../../lib/errors.ts';
import type { ObjectStorage } from '../../lib/storage.ts';
import type { JobQueue } from '../jobs/queue.ts';
import type { PaymentProvider } from '../payments/provider.ts';
import { runMaintenance } from './maintenance.service.ts';

export interface MaintenanceRouterDependencies {
  /** CRON_SECRET; null when scheduled maintenance is off. */
  cronSecret: string | null;
  storage: ObjectStorage | null;
  paymentProvider: PaymentProvider | null;
  jobQueue: JobQueue;
}

export function maintenanceRouter({
  cronSecret,
  storage,
  paymentProvider,
  jobQueue,
}: MaintenanceRouterDependencies): Router {
  const router = Router();

  router.get('/cron/maintenance', async (req, res) => {
    if (cronSecret === null) throw notFoundError();
    if (!bearerMatches(req.get('authorization'), cronSecret)) {
      throw new AppError(401, ErrorCode.UNAUTHENTICATED, 'Unauthenticated', {
        detail: 'This route is for the scheduler only.',
      });
    }
    const result = await runMaintenance({ storage, paymentProvider, jobQueue, logger: req.log });
    if (!result.ok) {
      // A 500 makes the run show as failed in Vercel's logs; the details are in ours.
      throw new AppError(500, ErrorCode.INTERNAL_ERROR, 'Maintenance failed', {
        detail: 'Some scheduled work failed. It is retried on the next run.',
      });
    }
    res.json(result);
  });

  return router;
}

/**
 * The secret to check, or null (route off), with a log line saying why it is off. Like
 * storageFromSetting: a bad CRON_SECRET turns off only the schedule, never the API.
 */
export function cronSecretFromSetting(
  setting: ScheduleSetting,
  logger: { warn(message: string): void; error(details: object, message: string): void },
): string | null {
  switch (setting.status) {
    case 'on':
      return setting.secret;
    case 'off':
      logger.warn('CRON_SECRET not set: scheduled maintenance is off');
      return null;
    case 'misconfigured':
      logger.error(
        { problems: setting.problems },
        'CRON_SECRET is invalid: scheduled maintenance is off until it is fixed',
      );
      return null;
  }
}

/**
 * Compares in constant time, so the response time doesn't reveal how much of a guess was
 * right. Hashing first gives both sides the same length, which timingSafeEqual needs.
 */
export function bearerMatches(header: string | undefined, secret: string): boolean {
  if (header === undefined) return false;
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(header), digest(`Bearer ${secret}`));
}

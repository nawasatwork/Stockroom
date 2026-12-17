// Scheduled maintenance: the backstops that keep running even when nobody uses a shop.
//
// 1. Release expired holds in every shop (ADR 0016). Correctness never depends on this:
//    holds are also released whenever an order needs the stock or someone reads orders.
//    It only stops abandoned checkouts showing items as sold out on a quiet shop.
// 2. Sweep storage: delete abandoned uploads and removed images that are due (ADR 0018).
// 3. Finish refunds the payment provider hasn't confirmed after 15 minutes (ADR 0021 §6).
// 4. Ring again for background jobs nobody ran: lost messages, dead workers (ADR 0022).
// 5. Once a night, put the public demo shop back (ADR 0030).
//
// All are safe to run twice at once (Vercel can deliver a run twice): every release and
// refund outcome is a conditional update on the order, a refund is asked for again with the
// same idempotency key, and deleting a stored object twice is harmless. The demo reset is
// claimed by one conditional update, so only one run does it.
import type { Logger } from 'pino';
import { resetDemoShopIfDue, type DemoResetResult } from '../../demo/demo-shop.ts';
import type { ObjectStorage } from '../../lib/storage.ts';
import { sweepStoredObjects } from '../catalogue/images.service.ts';
import { ringOverdueJobs } from '../jobs/jobs.service.ts';
import type { JobQueue } from '../jobs/queue.ts';
import { releaseExpiredHoldsEverywhere } from '../orders/orders.service.ts';
import type { PaymentProvider } from '../payments/provider.ts';
import { settleStuckRefunds, type StuckRefundsResult } from '../payments/refunds.service.ts';

export interface MaintenanceResult {
  /** Orders whose hold ran out and were cancelled now; null if that step failed. */
  releasedHolds: number | null;
  /** Stored objects deleted and failed; 'off' without storage, null if the step failed. */
  storageSweep: { deleted: number; failed: number } | 'off' | null;
  /** Stuck refunds settled and still pending; 'off' without payments, null if it failed. */
  stuckRefunds: StuckRefundsResult | 'off' | null;
  /** Background jobs that were late and are rung again; null if that step failed. */
  overdueJobs: number | null;
  /** Whether Demo Shop was put back this time; null if that step failed. */
  demoReset: DemoResetResult | null;
  /** True when every step ran. A failed step is logged and doesn't stop the others. */
  ok: boolean;
}

export interface MaintenanceDependencies {
  storage: ObjectStorage | null;
  paymentProvider: PaymentProvider | null;
  jobQueue: JobQueue;
  logger: Pick<Logger, 'info' | 'error'>;
  now?: Date;
}

export async function runMaintenance({
  storage,
  paymentProvider,
  jobQueue,
  logger,
  now = new Date(),
}: MaintenanceDependencies): Promise<MaintenanceResult> {
  let ok = true;

  let releasedHolds: number | null = null;
  try {
    releasedHolds = await releaseExpiredHoldsEverywhere(now);
  } catch (error) {
    ok = false;
    logger.error({ err: error }, 'Maintenance: releasing expired holds failed');
  }

  let storageSweep: MaintenanceResult['storageSweep'] = 'off';
  if (storage !== null) {
    try {
      storageSweep = await sweepStoredObjects(storage, now);
    } catch (error) {
      ok = false;
      storageSweep = null;
      logger.error({ err: error }, 'Maintenance: storage sweep failed');
    }
  }

  let stuckRefunds: MaintenanceResult['stuckRefunds'] = 'off';
  if (paymentProvider !== null) {
    try {
      stuckRefunds = await settleStuckRefunds(paymentProvider, now);
    } catch (error) {
      ok = false;
      stuckRefunds = null;
      logger.error({ err: error }, 'Maintenance: settling stuck refunds failed');
    }
  }

  let overdueJobs: number | null = null;
  try {
    overdueJobs = await ringOverdueJobs(jobQueue, now);
  } catch (error) {
    ok = false;
    logger.error({ err: error }, 'Maintenance: ringing for overdue jobs failed');
  }

  let demoReset: DemoResetResult | null = null;
  try {
    demoReset = await resetDemoShopIfDue(now);
  } catch (error) {
    ok = false;
    logger.error({ err: error }, 'Maintenance: resetting the demo shop failed');
  }

  const result = { releasedHolds, storageSweep, stuckRefunds, overdueJobs, demoReset, ok };
  logger.info({ maintenance: result }, 'Maintenance run finished');
  return result;
}

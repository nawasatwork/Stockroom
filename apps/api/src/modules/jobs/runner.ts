// Runs one job at a time, whoever rang (ADR 0022): claim it, call its handler, record what
// happened. Every step is a conditional update, so duplicate and late rings do nothing.
import { Types } from 'mongoose';
import type { Logger } from 'pino';
import { runWithRequestContext } from '../../lib/request-context.ts';
import { withTenant } from '../../lib/tenant-context.ts';
import { JobModel, type JobDocument, type JobType } from './job.model.ts';
import { createJobs, type Jobs } from './jobs.service.ts';
import type { JobQueue } from './queue.ts';

/** Thrown by a handler when trying again can't help: the job is dead at once. */
export class PermanentJobError extends Error {
  /** True if someone else has to fix it, such as a shop whose webhook address is down. */
  readonly notOurs: boolean;

  constructor(message: string, options: { cause?: unknown; notOurs?: boolean } = {}) {
    super(message, { cause: options.cause });
    this.name = 'PermanentJobError';
    this.notOurs = options.notOurs ?? false;
  }
}

export interface RunningJob {
  id: string;
  attempt: number;
  /** As stored: encrypted. Null if the job has none. */
  secret: string | null;
}

export interface JobHandler {
  /** Must be safe to run twice. Throws to be tried again, PermanentJobError to give up. */
  run(payload: unknown, job: RunningJob): Promise<void>;
  /**
   * Called before the job is marked dead, for handlers that keep a record of their own.
   * `error` is null when the last worker stopped without saying how it ended. May run
   * twice, like `run`: if the process dies here, the job is claimed and given up again.
   */
  onDead?(payload: unknown, job: { id: string; error: unknown }): Promise<void>;
  /** The wait after each failed attempt; one more attempt than there are waits. */
  retryDelaysMs: readonly number[];
}

export type JobHandlers = Record<JobType, JobHandler>;

/**
 * - `retry`, `dead`: the attempt failed; there is, or isn't, another one.
 * - `skipped`: nothing to do here (already claimed or finished, not due, unknown).
 */
export type JobOutcome = 'done' | 'retry' | 'dead' | 'skipped';

export interface JobRunner {
  /** Runs the job if it is due. Throws only when the database can't be reached. */
  run(jobId: string): Promise<JobOutcome>;
  /** Runs every job that is due now, one after another. */
  runDue(): Promise<void>;
}

/** Longer than a function can live (300 s), so a live worker never loses its job. */
export const LEASE_MS = 6 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
export const DONE_RETENTION_MS = 7 * DAY_MS;
export const DEAD_RETENTION_MS = 30 * DAY_MS;

/** A ring this much too early is repeated; anything later has its own message coming. */
const EARLY_RING_MS = 60_000;
const MAX_ERROR_LENGTH = 500;

/** Up to 20% extra, so jobs that failed together don't all come back together. */
export function withJitter(delayMs: number, random: () => number = Math.random): number {
  return Math.round(delayMs * (1 + random() * 0.2));
}

export function createJobRunner({
  handlers,
  queue,
  logger,
  now = () => new Date(),
}: {
  handlers: JobHandlers;
  queue: JobQueue;
  logger: Logger;
  now?: () => Date;
}): JobRunner {
  const jobs = createJobs(queue);
  const due = (at: Date) => ({
    $or: [
      { status: 'pending' as const, runAt: { $lte: at } },
      { status: 'running' as const, leaseUntil: { $lte: at } },
    ],
  });

  async function run(jobId: string): Promise<JobOutcome> {
    const found = Types.ObjectId.isValid(jobId) ? await JobModel.findById(jobId) : null;
    if (found === null) {
      logger.warn({ job: { id: jobId } }, 'Job not found');
      return 'skipped';
    }
    const log = logger.child({ job: { id: jobId, type: found.type } });
    if (!Object.hasOwn(handlers, found.type)) {
      // A newer deployment's job reached an older one. Left as it is, for maintenance to
      // ring again from the current deployment.
      log.warn('No handler for this type of job');
      return 'skipped';
    }
    const handler = handlers[found.type as JobType];

    const at = now();
    const job = await JobModel.findOneAndUpdate(
      { _id: found._id, ...due(at) },
      {
        $set: { status: 'running', leaseUntil: new Date(at.getTime() + LEASE_MS) },
        $inc: { attempt: 1 },
      },
      { returnDocument: 'after' },
    );
    if (job === null) {
      const early = found.runAt.getTime() - at.getTime();
      if (found.status === 'pending' && early > 0 && early <= EARLY_RING_MS) {
        await ring(jobId, found.runAt, log);
      }
      return 'skipped';
    }

    const maxAttempts = handler.retryDelaysMs.length + 1;
    if (job.attempt > maxAttempts) {
      // Every attempt was started, and the last worker died without saying how it ended.
      return giveUp(job, handler, log, null);
    }

    try {
      await inJobContext(job, log, jobs.ring, () =>
        handler.run(job.payload, {
          id: jobId,
          attempt: job.attempt,
          secret: job.secret ?? null,
        }),
      );
    } catch (error) {
      const delay = handler.retryDelaysMs[job.attempt - 1];
      if (error instanceof PermanentJobError || delay === undefined) {
        // Errors are reported to us (ADR 0031), so only what we can fix counts as one.
        const level = error instanceof PermanentJobError && error.notOurs ? 'warn' : 'error';
        log[level]({ err: error, attempt: job.attempt }, 'Job failed for good');
        return giveUp(job, handler, log, error);
      }
      const runAt = new Date(now().getTime() + withJitter(delay));
      log.warn({ err: error, attempt: job.attempt, runAt }, 'Job failed; it will be tried again');
      const updated = await JobModel.updateOne(ownedBy(job), {
        $set: { status: 'pending', runAt, leaseUntil: null, lastError: messageOf(error) },
      });
      if (updated.matchedCount === 0) return lostLease(log);
      await ring(jobId, runAt, log);
      return 'retry';
    }
    if (!(await finish(job, 'done', log))) return 'skipped';
    log.info({ attempt: job.attempt }, 'Job done');
    return 'done';
  }

  async function giveUp(
    job: JobDocument,
    handler: JobHandler,
    log: Logger,
    error: unknown,
  ): Promise<JobOutcome> {
    const id = job._id.toString();
    await inJobContext(job, log, jobs.ring, async () => {
      await handler.onDead?.(job.payload, { id, error });
    });
    const why = error === null ? 'The worker stopped before finishing' : messageOf(error);
    return (await finish(job, 'dead', log, why)) ? 'dead' : 'skipped';
  }

  /** The bell is a convenience: if it can't ring, maintenance finds the job. */
  async function ring(jobId: string, runAt: Date, log: Logger): Promise<void> {
    try {
      await queue.ring(jobId, runAt);
    } catch (error) {
      log.error({ err: error }, 'Could not ring for the job; maintenance will');
    }
  }

  /** False if another worker has taken the job over meanwhile: its result counts, not ours. */
  async function finish(
    job: JobDocument,
    status: 'done' | 'dead',
    log: Logger,
    lastError?: string,
  ): Promise<boolean> {
    const at = now();
    const keepMs = status === 'done' ? DONE_RETENTION_MS : DEAD_RETENTION_MS;
    const updated = await JobModel.updateOne(ownedBy(job), {
      $set: {
        status,
        leaseUntil: null,
        secret: null,
        finishedAt: at,
        expiresAt: new Date(at.getTime() + keepMs),
        ...(lastError === undefined ? {} : { lastError }),
      },
    });
    if (updated.matchedCount === 1) return true;
    lostLease(log);
    return false;
  }

  return {
    run,
    async runDue() {
      for (;;) {
        // Unknown types stay pending, so they are left out here: they would be found forever.
        const job = await JobModel.findOne(
          { ...due(now()), type: { $in: Object.keys(handlers) } },
          { _id: 1 },
        )
          .sort({ runAt: 1 })
          .lean();
        if (job === null) return;
        await run(job._id.toString());
      }
    },
  };
}

/** Matches only while this claim is the current one. */
function ownedBy(job: JobDocument) {
  return { _id: job._id, status: 'running' as const, attempt: job.attempt };
}

function lostLease(log: Logger): 'skipped' {
  log.warn('The job was taken over by another worker; this result is dropped');
  return 'skipped';
}

/** Handlers log with the job's id, and see only their shop's data (ADR 0012). */
function inJobContext(
  job: JobDocument,
  log: Logger,
  ringJob: Jobs['ring'],
  fn: () => Promise<void>,
): Promise<void> {
  const requestId = `job-${job._id.toString()}`;
  const context = { requestId, log, ip: '', userAgent: '', ringJob };
  const orgId = job.orgId ?? null;
  return runWithRequestContext(context, () => (orgId === null ? fn() : withTenant(orgId, fn)));
}

function messageOf(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, MAX_ERROR_LENGTH);
}

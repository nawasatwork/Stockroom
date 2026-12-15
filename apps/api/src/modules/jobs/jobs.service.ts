// Creating jobs, and finding the ones whose bell was lost (ADR 0022).
import type { ClientSession, Types } from 'mongoose';
import { isDuplicateKey } from '../../db/errors.ts';
import { runAfterResponse } from '../../lib/background.ts';
import type { DispatchJob } from '../events/dispatch.ts';
import type { ImportApplyJob, ImportCheckJob } from '../imports/import-jobs.ts';
import type { EmailJob } from '../mail/email-jobs.ts';
import type { DeliverJob } from '../webhooks/deliver.ts';
import { JobModel, type JobType } from './job.model.ts';
import type { JobQueue } from './queue.ts';

/** What each type of job carries. */
export interface JobPayloads {
  'email.send': EmailJob;
  'event.dispatch': DispatchJob;
  'webhook.deliver': DeliverJob;
  'import.check': ImportCheckJob;
  'import.apply': ImportApplyJob;
}

export type JobSpec = {
  [T in JobType]: {
    type: T;
    payload: JobPayloads[T];
    orgId?: Types.ObjectId;
    /** Only one job can ever have this name (while it is kept). */
    key?: string;
    /** Encrypted by the caller; erased when the job finishes. */
    secret?: string | null;
  };
}[JobType];

/** Enough to ring for a job once its transaction has committed. */
export interface JobRef {
  id: string;
  runAt: Date;
}

export interface Jobs {
  /**
   * Writes the job in the caller's transaction, so both happen or neither does. Call
   * `ring` after the commit: a worker woken earlier would not see the job yet.
   */
  create(spec: JobSpec, session: ClientSession): Promise<JobRef>;
  /** Wakes a worker, without waiting. If that fails, maintenance finds the job. */
  ring: (job: JobRef) => void;
  /**
   * Both at once, for work with no transaction around it. If a job with this key exists,
   * wakes a worker for that one instead.
   */
  add(spec: JobSpec): Promise<void>;
  /** Wakes a worker for the job with this key, if there is one. */
  ringByKey(key: string): Promise<void>;
}

/** Writes a job, in the caller's transaction if there is one. Ring after the commit. */
export async function createJob(spec: JobSpec, session?: ClientSession): Promise<JobRef> {
  const [job] = await JobModel.create(
    [{ ...spec, runAt: new Date() }],
    session === undefined ? {} : { session },
  );
  if (job === undefined) throw new Error('Job was not created');
  return { id: job._id.toString(), runAt: job.runAt };
}

export function createJobs(queue: JobQueue): Jobs {
  function ring(job: JobRef): void {
    runAfterResponse('ring-job', () => queue.ring(job.id, job.runAt));
  }
  return {
    create: createJob,
    ring,
    async add(spec) {
      ring(await createOrFind(spec));
    },
    async ringByKey(key) {
      const job = await findByKey(key);
      if (job !== null) ring(job);
    },
  };
}

async function createOrFind(spec: JobSpec): Promise<JobRef> {
  try {
    return await createJob(spec);
  } catch (error) {
    if (spec.key === undefined || !isDuplicateKey(error)) throw error;
    const existing = await findByKey(spec.key);
    if (existing === null) throw error;
    return existing;
  }
}

async function findByKey(key: string): Promise<JobRef | null> {
  const job = await JobModel.findOne({ key }, { runAt: 1 }).lean();
  return job === null ? null : { id: job._id.toString(), runAt: job.runAt };
}

/** A job this late was not just slow: its message was lost, or never sent. */
export const OVERDUE_AFTER_MS = 2 * 60 * 1000;
const OVERDUE_BATCH = 100;

/**
 * Rings again for jobs nobody ran: the crash between commit and ring, a queue outage, a
 * worker that died mid-job. Returns how many. Ringing for a job that is about to run
 * anyway is harmless (only one worker can claim it).
 */
export async function ringOverdueJobs(queue: JobQueue, now: Date): Promise<number> {
  const late = new Date(now.getTime() - OVERDUE_AFTER_MS);
  const jobs = await JobModel.find(
    {
      $or: [
        { status: 'pending', runAt: { $lte: late } },
        { status: 'running', leaseUntil: { $lte: now } },
      ],
    },
    { _id: 1 },
  )
    .sort({ runAt: 1 })
    .limit(OVERDUE_BATCH)
    .lean();
  for (const job of jobs) await queue.ring(job._id.toString(), now);
  return jobs.length;
}

// Vercel Queues as the doorbell (ADR 0022): production only. The one file that knows it.
import { QueueClient } from '@vercel/queue';
import type { JobQueue } from './queue.ts';

/** Must match the trigger in vercel.json. */
export const JOBS_TOPIC = 'jobs';

/** A message outlives its delay by this much, in case the consumer is failing. */
const RETENTION_MARGIN_SECONDS = 60 * 60;

/** No credentials to set: on Vercel the client signs in with the deployment's own identity. */
export function createVercelQueue(): {
  queue: JobQueue;
  /** The consumer function's `(req, res)` handler (api/jobs.js). */
  consumer(run: (jobId: string) => Promise<void>): ReturnType<QueueClient['handleNodeCallback']>;
} {
  const client = new QueueClient();
  return {
    queue: {
      async ring(jobId, runAt) {
        // Rounded up: a message that arrives before `runAt` finds a job that isn't due.
        const delaySeconds = Math.max(0, Math.ceil((runAt.getTime() - Date.now()) / 1000));
        await client.send(
          JOBS_TOPIC,
          { jobId },
          { delaySeconds, retentionSeconds: delaySeconds + RETENTION_MARGIN_SECONDS },
        );
      },
    },
    consumer(run) {
      return client.handleNodeCallback(async (message: unknown) => {
        // A failed job doesn't throw: its retry is ours (a new message). This throws only
        // when the job could not be looked at (database down), and then Vercel rings again.
        await run(jobIdOf(message));
      });
    },
  };
}

function jobIdOf(message: unknown): string {
  const jobId = (message as { jobId?: unknown } | null)?.jobId;
  return typeof jobId === 'string' ? jobId : '';
}

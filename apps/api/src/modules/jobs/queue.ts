// The doorbell (ADR 0022): tells a worker that a job is ready. It may ring twice, late or
// never; the job itself is in MongoDB, so the worst case is a delay.
import type { Logger } from 'pino';
import type { JobRunner } from './runner.ts';

export interface JobQueue {
  /** Wakes a worker for this job at `runAt`, or at once if that has passed. */
  ring(jobId: string, runAt: Date): Promise<void>;
}

export interface PollingWorker {
  queue: JobQueue;
  start(runner: JobRunner): void;
  /** Stops looking for jobs and waits for the running ones. */
  stop(): Promise<void>;
}

/**
 * The worker for a long-running process: local development, Playwright, or a host that
 * runs one (ADR 0022). It looks for due jobs every second, and at once when rung.
 */
export function createPollingWorker({
  logger,
  intervalMs = 1000,
}: {
  logger: Pick<Logger, 'error'>;
  intervalMs?: number;
}): PollingWorker {
  let runner: JobRunner | undefined;
  let timer: NodeJS.Timeout | undefined;
  let active: Promise<void> | undefined;
  let again = false;

  /** One look at a time; a ring during a look causes another one right after it. */
  function look(): void {
    const current = runner;
    if (current === undefined) return;
    if (active !== undefined) {
      again = true;
      return;
    }
    active = current
      .runDue()
      .then(undefined, (error: unknown) => {
        logger.error({ err: error }, 'Looking for due jobs failed');
      })
      .finally(() => {
        active = undefined;
        if (again) {
          again = false;
          look();
        }
      });
  }

  return {
    queue: {
      ring() {
        look();
        return Promise.resolve();
      },
    },
    start(jobRunner) {
      runner = jobRunner;
      timer = setInterval(look, intervalMs);
    },
    async stop() {
      clearInterval(timer);
      runner = undefined;
      await active;
    },
  };
}

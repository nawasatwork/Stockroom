// Every type of job and what runs it. The type makes a missing handler a compile error.
import { createDispatchHandler } from '../events/dispatch.ts';
import { createEmailHandler, type EmailHandlerDependencies } from '../mail/email-jobs.ts';
import { createJobs } from './jobs.service.ts';
import type { JobQueue } from './queue.ts';
import type { JobHandlers } from './runner.ts';

export interface JobHandlerDependencies extends EmailHandlerDependencies {
  /** For jobs that create other jobs. */
  queue: JobQueue;
}

export function createJobHandlers({ queue, ...email }: JobHandlerDependencies): JobHandlers {
  return {
    'email.send': createEmailHandler(email),
    'event.dispatch': createDispatchHandler({ jobs: createJobs(queue) }),
  };
}

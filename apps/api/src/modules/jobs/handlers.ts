// Every type of job and what runs it. The type makes a missing handler a compile error.
import { createDispatchHandler } from '../events/dispatch.ts';
import { createEmailHandler, type EmailHandlerDependencies } from '../mail/email-jobs.ts';
import { createDeliverHandler } from '../webhooks/deliver.ts';
import type { WebhookSender } from '../webhooks/sender.ts';
import { createJobs } from './jobs.service.ts';
import type { JobQueue } from './queue.ts';
import type { JobHandlers } from './runner.ts';

export interface JobHandlerDependencies extends EmailHandlerDependencies {
  /** For jobs that create other jobs. */
  queue: JobQueue;
  /** Calls the shops' webhook endpoints (ADR 0024). */
  webhookSender: WebhookSender;
}

export function createJobHandlers({
  queue,
  webhookSender,
  ...email
}: JobHandlerDependencies): JobHandlers {
  const { secretBox } = email;
  return {
    'email.send': createEmailHandler(email),
    'event.dispatch': createDispatchHandler({
      jobs: createJobs(queue),
      webhooks: secretBox !== null,
    }),
    'webhook.deliver': createDeliverHandler({ sender: webhookSender, secretBox }),
  };
}

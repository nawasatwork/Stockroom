import type { Logger } from 'pino';
import { runAfterResponse } from '../../src/lib/background.ts';
import { createLogger } from '../../src/lib/logger.ts';
import type { ObjectStorage } from '../../src/lib/storage.ts';
import type { SecretBox } from '../../src/lib/secret-box.ts';
import { createJobHandlers } from '../../src/modules/jobs/handlers.ts';
import type { JobQueue } from '../../src/modules/jobs/queue.ts';
import { createJobRunner } from '../../src/modules/jobs/runner.ts';
import type { Mailer } from '../../src/modules/mail/mailer.ts';
import type { RateLimitStore } from '../../src/modules/rate-limit/store.ts';
import { createWebhookSender, type WebhookSender } from '../../src/modules/webhooks/sender.ts';
import { unlimitedRateLimitStore } from './memory-rate-limit-store.ts';

/**
 * A queue that runs each job as soon as it is rung, as background work of this process:
 * `settleBackgroundTasks()` waits for it. Retries, which are due later, are left alone.
 */
export function inlineJobs({
  mailer,
  rateLimitStore = unlimitedRateLimitStore,
  logger = createLogger({ level: 'silent', pretty: false }),
  secretBox = null,
  webhookSender = createWebhookSender(),
  storage = null,
}: {
  mailer: Mailer;
  rateLimitStore?: RateLimitStore;
  logger?: Logger;
  secretBox?: SecretBox | null;
  webhookSender?: WebhookSender;
  storage?: ObjectStorage | null;
}): JobQueue {
  const queue: JobQueue = {
    ring(jobId, runAt) {
      if (runAt.getTime() <= Date.now()) {
        runAfterResponse('job', async () => {
          await runner.run(jobId);
        });
      }
      return Promise.resolve();
    },
  };
  const runner = createJobRunner({
    queue,
    logger,
    handlers: createJobHandlers({
      queue,
      mailer,
      appOrigin: 'http://localhost:5173',
      rateLimitStore,
      secretBox,
      webhookSender,
      storage,
    }),
  });
  return queue;
}

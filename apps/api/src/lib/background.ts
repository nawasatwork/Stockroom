// Work that runs after the response has been sent (ADR 0014).
//
// Used where waiting would leak information through timing: whether an account exists
// decides whether an email is sent, so the sending must not delay the answer.
import { waitUntil } from '@vercel/functions';
import { getRequestContext } from './request-context.ts';

const pending = new Set<Promise<void>>();

/**
 * Starts `task` without waiting for it.
 *
 * - On Vercel, `waitUntil` keeps the function instance alive until the task settles; without
 *   it the instance may be frozen the moment the response is sent, mid-task. Elsewhere
 *   `waitUntil` does nothing and the task just runs in this process.
 * - A failure is logged (with the request's ID) and goes no further: the response is
 *   already gone, and the caller must not learn whether the task had anything to do.
 * - The task keeps the request's context (AsyncLocalStorage), so its logs and audit
 *   events are linked to the request that started it.
 */
export function runAfterResponse(name: string, task: () => Promise<void>): void {
  const log = getRequestContext()?.log;
  const promise: Promise<void> = Promise.resolve()
    .then(task)
    .then(undefined, (error: unknown) => {
      if (log) log.error({ err: error, task: name }, 'Background task failed');
      else console.error(`Background task "${name}" failed`, error);
    })
    .finally(() => {
      pending.delete(promise);
    });
  pending.add(promise);
  waitUntil(promise);
}

/**
 * Resolves once every background task, including ones they start, has settled. For tests
 * and scripts (the demo seed); request handlers never wait for their background work.
 */
export async function settleBackgroundTasks(): Promise<void> {
  while (pending.size > 0) await Promise.all(pending);
}

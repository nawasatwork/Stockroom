// Per-request context available anywhere in the code that runs for a request, including
// after `await`, without passing `req` through every function.
//
// How: AsyncLocalStorage (built into Node) remembers a value for an async call chain.
// Everything started inside `storage.run(context, fn)` sees `context`; other requests
// running at the same time each see their own.
//
// PR 7 adds the organisation here, which is how tenant scoping is enforced in one
// central place (ADR 0012).
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Logger } from 'pino';

export interface RequestContext {
  requestId: string;
  /** Child logger that adds `requestId` to every line it writes. */
  log: Logger;
  /** Client IP as resolved by the trusted-proxy setting (ADR 0013). For audit events. */
  ip: string;
  userAgent: string;
  /** Wakes a worker for a job written by this request (ADR 0022). See ringJob. */
  ringJob?: (job: { id: string; runAt: Date }) => void;
}

const storage = new AsyncLocalStorage<RequestContext>();

export function runWithRequestContext<T>(context: RequestContext, fn: () => T): T {
  return storage.run(context, fn);
}

/**
 * Wakes a worker for a job whose transaction has just committed. For code deep inside a
 * request or a job, such as an order changing status, that has no queue at hand. Without
 * one (a script) the job waits for maintenance, as it does when a message is lost.
 */
export function ringJob(job: { id: string; runAt: Date }): void {
  storage.getStore()?.ringJob?.(job);
}

/** The current request's context, or undefined outside a request (e.g. at startup). */
export function getRequestContext(): RequestContext | undefined {
  return storage.getStore();
}

// Per-request context available anywhere in the code that runs for a request, including
// after `await`, without passing `req` through every function.
//
// How: AsyncLocalStorage (built into Node) remembers a value for an async call chain.
// Everything started inside `storage.run(context, fn)` sees `context`; other requests
// running at the same time each see their own.
//
// M1 will add the authenticated user and organisation here, which is how tenant scoping
// can be enforced in one central place.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Logger } from 'pino';

export interface RequestContext {
  requestId: string;
  /** Child logger that adds `requestId` to every line it writes. */
  log: Logger;
}

const storage = new AsyncLocalStorage<RequestContext>();

export function runWithRequestContext<T>(context: RequestContext, fn: () => T): T {
  return storage.run(context, fn);
}

/** The current request's context, or undefined outside a request (e.g. at startup). */
export function getRequestContext(): RequestContext | undefined {
  return storage.getStore();
}

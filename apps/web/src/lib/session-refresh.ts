// Keeps the user signed in when the 10-minute access token expires (ADR 0009).
//
// When a request gets 401 UNAUTHENTICATED, the API client asks this module to refresh:
// POST /api/auth/refresh swaps the refresh cookie for new cookies, and the request is
// sent again. Two things make that safe with several tabs open:
//
// 1. Web Locks: only one tab refreshes at a time. Without it, two tabs would present the
//    same refresh token at once, and the server can't tell that from token theft.
// 2. A shared "last refreshed at" in localStorage: a tab that waited for the lock checks
//    whether another tab refreshed meanwhile. If so, the cookies (shared by all tabs) are
//    already new and it just retries, without rotating the token again.
//
// Signing in takes its turn under the same lock. The sign-in page asks who is signed in
// when it opens, and that can end in a refused refresh, which deletes the cookies. If the
// refusal arrived after a quick sign-in (a saved password, a slow first answer), it would
// delete the new ones.
//
// The server's 10-second grace window (REFRESH_SUPERSEDED) is the last safety net, for
// browsers without Web Locks.
import { ErrorCode, problemDetailsSchema } from '@stockroom/shared';
import { ApiError } from './api-error.ts';

export const REFRESH_LOCK = 'stockroom-auth-refresh';
export const LAST_REFRESH_KEY = 'stockroom:lastRefreshAt';
/** A refresh by another tab this recent means the cookies are already fresh. */
export const RECENT_REFRESH_MS = 5_000;

export interface RefreshDependencies {
  fetch: typeof fetch;
  /** navigator.locks, when the browser has it. */
  locks?: Pick<LockManager, 'request'> | undefined;
  storage?: Pick<Storage, 'getItem' | 'setItem'> | undefined;
  now?: () => number;
}

export interface SessionRefresher {
  refresh: () => Promise<boolean>;
  /** Runs a request that brings new cookies while no refresh is running. */
  signIn: <T>(request: () => Promise<T>) => Promise<T>;
}

/**
 * `refresh()` resolves true if the session was refreshed (retry the request),
 * false if it has ended (signed out). Throws ApiError if the refresh couldn't be tried
 * (rate limited, server down): that is not a reason to sign the user out.
 */
export function createSessionRefresher({
  fetch: fetchImpl,
  locks,
  storage,
  now = Date.now,
}: RefreshDependencies): SessionRefresher {
  let inFlight: Promise<boolean> | undefined;
  const takeTurn: TakeTurn = locks
    ? async (task) => await locks.request(REFRESH_LOCK, task)
    : turnsInThisTab();

  async function refreshOnce(): Promise<boolean> {
    const last = Number(storage?.getItem(LAST_REFRESH_KEY) ?? 0);
    if (now() - last < RECENT_REFRESH_MS) return true;

    const response = await fetchImpl('/api/auth/refresh', {
      method: 'POST',
      headers: { Accept: 'application/json' },
    });
    if (response.status === 204) {
      storage?.setItem(LAST_REFRESH_KEY, String(now()));
      return true;
    }
    const body: unknown = await response.json().catch(() => undefined);
    const problem = problemDetailsSchema.safeParse(body);
    if (response.status === 401) {
      // Another request refreshed a moment ago: the browser already has the new cookies.
      return problem.success && problem.data.code === ErrorCode.REFRESH_SUPERSEDED;
    }
    throw new ApiError(response.status, problem.success ? problem.data : undefined);
  }

  return {
    refresh: () => {
      // Several requests in this tab failing at once share one refresh.
      inFlight ??= takeTurn(refreshOnce).finally(() => {
        inFlight = undefined;
      });
      return inFlight;
    },
    signIn: (request) =>
      takeTurn(async () => {
        const result = await request();
        // The cookies are new: a refresh that waited for this has nothing left to do.
        storage?.setItem(LAST_REFRESH_KEY, String(now()));
        return result;
      }),
  };
}

type TakeTurn = <T>(task: () => Promise<T>) => Promise<T>;

/** Without Web Locks: one after the other, in this tab only. */
function turnsInThisTab(): TakeTurn {
  let last: Promise<unknown> = Promise.resolve();
  return (task) => {
    const run = last.then(task);
    last = run.catch(() => undefined);
    return run;
  };
}

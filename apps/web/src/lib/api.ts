// The one way the dashboard talks to the API.
//
// - Paths are relative ("/api/..."): the browser only ever talks to its own origin, and
//   the Vite proxy (dev) or Vercel rewrite (prod) forwards to the API (ADR 0005). So the
//   auth cookies are first-party, and the browser marks requests Sec-Fetch-Site:
//   same-origin, which is what the API's CSRF check wants (ADR 0010).
// - Every response is validated with a zod schema from @stockroom/shared, so a mismatch
//   between API and dashboard fails loudly here instead of as `undefined` in the UI.
// - Error responses are parsed as RFC 9457 Problem Details (ADR 0004).
// - An expired access token is refreshed once and the request retried (ADR 0009).
import { ErrorCode, problemDetailsSchema } from '@stockroom/shared';
import type { z } from 'zod';
import { ApiError } from './api-error.ts';
import { createSessionRefresher } from './session-refresh.ts';

export { ApiError } from './api-error.ts';

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface ApiClientDependencies {
  fetch: typeof fetch;
  refresh: () => Promise<boolean>;
}

const signedOutListeners = new Set<() => void>();

/** Called when the session has ended (refresh refused). Returns an unsubscribe function. */
export function onSignedOut(listener: () => void): () => void {
  signedOutListeners.add(listener);
  return () => signedOutListeners.delete(listener);
}

export function createApiClient({ fetch: fetchImpl, refresh }: ApiClientDependencies) {
  function send(method: Method, path: string, body: unknown): Promise<Response> {
    const init: RequestInit = { method, headers: { Accept: 'application/json' } };
    if (body !== undefined) {
      init.headers = { Accept: 'application/json', 'Content-Type': 'application/json' };
      init.body = JSON.stringify(body);
    }
    return fetchImpl(path, init);
  }

  /**
   * Sends a request; returns the body parsed with `schema`, or undefined without one
   * (for 202/204 answers whose body doesn't matter). Throws ApiError otherwise.
   */
  async function request<T = undefined>(
    method: Method,
    path: string,
    options: { body?: unknown; schema?: z.ZodType<T> } = {},
  ): Promise<T> {
    let response = await send(method, path, options.body);

    // The sign-in endpoints answer 401 for their own reasons (wrong password, refresh
    // refused); only other endpoints mean "access token expired".
    if (response.status === 401 && !path.startsWith('/api/auth/')) {
      const code = await problemCode(response.clone());
      if (code === ErrorCode.UNAUTHENTICATED) {
        if (await refresh()) response = await send(method, path, options.body);
        if (response.status === 401) for (const listener of signedOutListeners) listener();
      }
    }

    const body: unknown =
      response.status === 204 ? undefined : await response.json().catch(() => undefined);
    if (!response.ok) {
      const parsed = problemDetailsSchema.safeParse(body);
      throw new ApiError(response.status, parsed.success ? parsed.data : undefined);
    }
    return (options.schema ? options.schema.parse(body) : undefined) as T;
  }

  return { request };
}

async function problemCode(response: Response): Promise<string | undefined> {
  const body: unknown = await response.json().catch(() => undefined);
  const parsed = problemDetailsSchema.safeParse(body);
  return parsed.success ? parsed.data.code : undefined;
}

// The app's client, on the browser's real fetch, Web Locks and localStorage.
const browserFetch: typeof fetch = (input, init) => fetch(input, init);
const client = createApiClient({
  fetch: browserFetch,
  refresh: createSessionRefresher({
    fetch: browserFetch,
    locks: typeof navigator !== 'undefined' && 'locks' in navigator ? navigator.locks : undefined,
    storage: typeof localStorage !== 'undefined' ? localStorage : undefined,
  }),
});

export const api = client.request;

/** GET with a schema: kept for the status page and simple reads. */
export function apiGet<T>(path: string, schema: z.ZodType<T>): Promise<T> {
  return api('GET', path, { schema });
}

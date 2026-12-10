// Who is signed in, as the rest of the dashboard sees it.
import { meResponseSchema, type MeResponse } from '@stockroom/shared';
import { queryOptions, useQuery, type QueryClient } from '@tanstack/react-query';
import { api, ApiError } from './api.ts';

export const ME_QUERY_KEY = ['me'] as const;

/**
 * The current user and their organisations, or null when signed out. The API client
 * refreshes an expired access token first, so null really means "no session".
 */
export const meQuery = queryOptions({
  queryKey: ME_QUERY_KEY,
  queryFn: async (): Promise<MeResponse | null> => {
    try {
      return await api('GET', '/api/me', { schema: meResponseSchema });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return null;
      throw error;
    }
  },
  staleTime: 60_000,
});

export function useMe() {
  return useQuery(meQuery);
}

/**
 * Hands the dashboard to a new user, or to nobody (`null`) on sign-out. Everything cached
 * for the previous user goes, but the ['me'] entry is updated in place, not removed:
 * `queryClient.clear()` would drop the entry the header is still watching, so the header
 * would keep showing the old state while fresh data lands in a new entry it never sees.
 */
export function switchUser(queryClient: QueryClient, me: MeResponse | null): void {
  queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== ME_QUERY_KEY[0] });
  queryClient.setQueryData(ME_QUERY_KEY, me);
}

/**
 * Where to go after signing in. Only a path on this site: `?next=https://evil.example`
 * or `//evil.example` would turn the sign-in page into an open redirect for phishing.
 */
export function safeNext(next: string | null, fallback = '/'): string {
  if (next === null || !next.startsWith('/') || next.startsWith('//') || next.includes('\\')) {
    return fallback;
  }
  return next;
}

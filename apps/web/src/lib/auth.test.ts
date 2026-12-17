import type { MeResponse } from '@stockroom/shared';
import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { ME_QUERY_KEY, switchUser } from './auth.ts';

function user(name: string): MeResponse {
  return {
    user: {
      id: name,
      email: `${name}@shop.example`,
      name,
      emailVerified: true,
      createdAt: new Date(0).toISOString(),
    },
    memberships: [],
    demo: false,
  };
}

/** Something on screen watching ['me'], like the header's user menu. */
function watchMe(queryClient: QueryClient) {
  const observer = new QueryObserver<MeResponse | null>(queryClient, {
    queryKey: ME_QUERY_KEY,
    queryFn: () => Promise.resolve(null),
    staleTime: Infinity,
  });
  const stop = observer.subscribe(() => undefined);
  return { current: () => observer.getCurrentResult().data, stop };
}

describe('switchUser', () => {
  it('updates what is already on screen when someone signs in', () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(ME_QUERY_KEY, null);
    const header = watchMe(queryClient);

    switchUser(queryClient, user('ada'));

    expect(header.current()?.user.name).toBe('ada');
    header.stop();
  });

  it('updates what is already on screen when someone signs out', () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(ME_QUERY_KEY, user('ada'));
    const header = watchMe(queryClient);

    switchUser(queryClient, null);

    expect(header.current()).toBeNull();
    header.stop();
  });

  it('forgets everything else the previous user could see', () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(ME_QUERY_KEY, user('ada'));
    queryClient.setQueryData(['org', 'o1', 'members'], ['secret']);
    queryClient.setQueryData(['sessions'], ['device']);

    switchUser(queryClient, user('bob'));

    expect(queryClient.getQueryData(['org', 'o1', 'members'])).toBeUndefined();
    expect(queryClient.getQueryData(['sessions'])).toBeUndefined();
    expect(queryClient.getQueryData<MeResponse>(ME_QUERY_KEY)?.user.name).toBe('bob');
  });
});

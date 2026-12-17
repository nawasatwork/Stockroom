import { ErrorCode, problemTypeUrl, meResponseSchema } from '@stockroom/shared';
import { describe, expect, it, vi } from 'vitest';
import { createApiClient, onSignedOut } from './api.ts';

function problem(status: number, code: string) {
  return Response.json(
    { type: problemTypeUrl(code as ErrorCode), title: 't', status, code, requestId: 'r' },
    { status },
  );
}

const me = {
  user: {
    id: '1',
    email: 'a@shop.example',
    name: 'A',
    emailVerified: true,
    createdAt: new Date(0).toISOString(),
  },
  memberships: [],
  demo: false,
};

describe('api client', () => {
  it('sends JSON bodies and parses the response with the schema', async () => {
    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(Response.json(me)));
    const { request } = createApiClient({ fetch: fetchMock, refresh: () => Promise.resolve(true) });
    await expect(
      request('POST', '/api/x', { body: { a: 1 }, schema: meResponseSchema }),
    ).resolves.toEqual(me);
    const init = fetchMock.mock.calls[0]?.[1];
    expect(init?.body).toBe('{"a":1}');
    expect(init?.headers).toMatchObject({ 'Content-Type': 'application/json' });
  });

  it('refreshes once on UNAUTHENTICATED and retries the request', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(problem(401, ErrorCode.UNAUTHENTICATED))
      .mockResolvedValueOnce(Response.json(me));
    const refresh = vi.fn(() => Promise.resolve(true));
    const { request } = createApiClient({ fetch: fetchMock, refresh });

    await expect(request('GET', '/api/me', { schema: meResponseSchema })).resolves.toEqual(me);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('announces sign-out when the refresh is refused', async () => {
    const listener = vi.fn();
    const unsubscribe = onSignedOut(listener);
    const { request } = createApiClient({
      fetch: () => Promise.resolve(problem(401, ErrorCode.UNAUTHENTICATED)),
      refresh: () => Promise.resolve(false),
    });
    await expect(request('GET', '/api/me')).rejects.toMatchObject({ status: 401 });
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('never refreshes for the sign-in endpoints themselves (a wrong password is not expiry)', async () => {
    const refresh = vi.fn(() => Promise.resolve(true));
    const { request } = createApiClient({
      fetch: () => Promise.resolve(problem(401, ErrorCode.INVALID_CREDENTIALS)),
      refresh,
    });
    await expect(request('POST', '/api/auth/login', { body: {} })).rejects.toMatchObject({
      status: 401,
    });
    expect(refresh).not.toHaveBeenCalled();
  });

  it('leaves 204 answers without a body alone', async () => {
    const { request } = createApiClient({
      fetch: () => Promise.resolve(new Response(null, { status: 204 })),
      refresh: () => Promise.resolve(true),
    });
    await expect(request('POST', '/api/auth/logout')).resolves.toBeUndefined();
  });
});

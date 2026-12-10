import { ErrorCode, problemTypeUrl } from '@stockroom/shared';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from './api-error.ts';
import { createSessionRefresher, LAST_REFRESH_KEY, RECENT_REFRESH_MS } from './session-refresh.ts';

function problem(status: number, code: string) {
  return Response.json(
    { type: problemTypeUrl(code as ErrorCode), title: 't', status, code, requestId: 'r' },
    { status },
  );
}

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

/** Web Locks with one lock queue, like the browser's. */
function fakeLocks() {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    request: ((_name: string, callback: () => Promise<unknown>) => {
      const run = tail.then(callback);
      tail = run.catch(() => undefined);
      return run;
    }) as unknown as LockManager['request'],
  };
}

describe('createSessionRefresher', () => {
  it('refreshes and remembers when', async () => {
    const storage = memoryStorage();
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response(null, { status: 204 })),
    );
    const refresh = createSessionRefresher({ fetch: fetchMock, storage, now: () => 1_000_000 });

    await expect(refresh()).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/auth/refresh',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(storage.getItem(LAST_REFRESH_KEY)).toBe('1000000');
  });

  it('skips the refresh when another tab did one just now', async () => {
    const storage = memoryStorage();
    storage.setItem(LAST_REFRESH_KEY, String(1_000_000));
    const fetchMock = vi.fn<typeof fetch>();
    const refresh = createSessionRefresher({
      fetch: fetchMock,
      storage,
      now: () => 1_000_000 + RECENT_REFRESH_MS - 1,
    });
    await expect(refresh()).resolves.toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shares one refresh between requests that fail together in one tab', async () => {
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response(null, { status: 204 })),
    );
    const refresh = createSessionRefresher({ fetch: fetchMock });
    await Promise.all([refresh(), refresh(), refresh()]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("serialises tabs with Web Locks: the second sees the first one's refresh and skips", async () => {
    // Two "tabs": separate refreshers sharing the lock manager and localStorage.
    const locks = fakeLocks();
    const storage = memoryStorage();
    let calls = 0;
    const fetchMock = vi.fn<typeof fetch>(async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return new Response(null, { status: 204 });
    });
    const tabA = createSessionRefresher({ fetch: fetchMock, locks, storage });
    const tabB = createSessionRefresher({ fetch: fetchMock, locks, storage });

    await expect(Promise.all([tabA(), tabB()])).resolves.toEqual([true, true]);
    expect(calls).toBe(1);
  });

  it('treats REFRESH_SUPERSEDED as refreshed (the cookies are already new)', async () => {
    const refresh = createSessionRefresher({
      fetch: () => Promise.resolve(problem(401, ErrorCode.REFRESH_SUPERSEDED)),
    });
    await expect(refresh()).resolves.toBe(true);
  });

  it('reports a session that has ended', async () => {
    const refresh = createSessionRefresher({
      fetch: () => Promise.resolve(problem(401, ErrorCode.UNAUTHENTICATED)),
    });
    await expect(refresh()).resolves.toBe(false);
  });

  it('throws on other failures instead of signing the user out', async () => {
    const refresh = createSessionRefresher({
      fetch: () => Promise.resolve(problem(503, ErrorCode.SERVICE_UNAVAILABLE)),
    });
    await expect(refresh()).rejects.toBeInstanceOf(ApiError);
  });
});

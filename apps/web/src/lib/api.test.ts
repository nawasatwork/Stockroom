import { ErrorCode, problemTypeUrl, readyResponseSchema } from '@stockroom/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, apiGet } from './api.ts';

function mockFetch(status: number, body: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(new Response(JSON.stringify(body), { status }))),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('apiGet', () => {
  it('returns the validated body on success', async () => {
    mockFetch(200, { status: 'ready', checks: { mongo: 'up' } });
    await expect(apiGet('/api/ready', readyResponseSchema)).resolves.toEqual({
      status: 'ready',
      checks: { mongo: 'up' },
    });
  });

  it('throws when a successful body does not match the schema', async () => {
    mockFetch(200, { status: 'something else' });
    await expect(apiGet('/api/ready', readyResponseSchema)).rejects.toThrow();
  });

  it('throws ApiError carrying the Problem Details of an error response', async () => {
    const problem = {
      type: problemTypeUrl(ErrorCode.SERVICE_UNAVAILABLE),
      title: 'Service unavailable',
      status: 503,
      detail: 'Unavailable: redis',
      code: ErrorCode.SERVICE_UNAVAILABLE,
      requestId: 'req-1',
    };
    mockFetch(503, problem);
    const error = await apiGet('/api/ready', readyResponseSchema).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 503, problem, message: 'Unavailable: redis' });
  });

  it('throws ApiError without a problem when the error body is not Problem Details', async () => {
    // e.g. the hosting platform's own error page while the API is starting up
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response('<html>Bad gateway</html>', { status: 502 }))),
    );
    const error = await apiGet('/api/ready', readyResponseSchema).catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 502, problem: undefined });
  });
});

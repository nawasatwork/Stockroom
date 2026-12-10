import { problemDetailsSchema } from '@stockroom/shared';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { testAppConfig } from './helpers/app-config.ts';
import { captureLogger } from './helpers/capture-logger.ts';

function makeApp(ensureConnected: () => Promise<void>) {
  return createApp({
    ...testAppConfig,
    logger: captureLogger().logger,
    readinessChecks: [{ name: 'mongo', check: () => Promise.resolve() }],
    ensureConnected,
  });
}

describe('ensureConnected (serverless)', () => {
  it('connects before the request reaches a route', async () => {
    const ensureConnected = vi.fn(() => Promise.resolve());
    const res = await request(makeApp(ensureConnected)).get('/api/ready');
    expect(res.status).toBe(200);
    expect(ensureConnected).toHaveBeenCalledOnce();
  });

  it('returns 503 Problem Details when the connection cannot be opened', async () => {
    const app = makeApp(() => Promise.reject(new Error('querySrv ENOTFOUND cluster0.example')));
    const res = await request(app).get('/api/ready');
    expect(res.status).toBe(503);
    const problem = problemDetailsSchema.parse(res.body);
    expect(problem.code).toBe('SERVICE_UNAVAILABLE');
    expect(JSON.stringify(problem)).not.toContain('ENOTFOUND'); // no internals leaked
  });

  it('answers liveness without touching the database', async () => {
    const ensureConnected = vi.fn(() => Promise.reject(new Error('down')));
    const res = await request(makeApp(ensureConnected)).get('/api/health');
    expect(res.status).toBe(200);
    expect(ensureConnected).not.toHaveBeenCalled();
  });
});

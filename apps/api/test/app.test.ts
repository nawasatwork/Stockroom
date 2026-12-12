import { PROBLEM_CONTENT_TYPE, problemDetailsSchema } from '@stockroom/shared';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import type { ReadinessCheck } from '../src/modules/health/health.routes.ts';
import { testAppConfig } from './helpers/app-config.ts';
import { captureLogger } from './helpers/capture-logger.ts';

const up: ReadinessCheck = { name: 'mongo', check: () => Promise.resolve() };
const down: ReadinessCheck = {
  name: 'redis',
  check: () => Promise.reject(new Error('ECONNREFUSED')),
};

function makeApp(readinessChecks: ReadinessCheck[] = [up]) {
  const { logger, lines } = captureLogger();
  return { app: createApp({ ...testAppConfig, logger, readinessChecks }), lines };
}

describe('GET /api/health', () => {
  it('returns 200 without checking dependencies', async () => {
    const { app } = makeApp([down]);
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('forbids caching of API responses, including errors', async () => {
    const { app } = makeApp();
    expect((await request(app).get('/api/health')).headers['cache-control']).toBe('no-store');
    expect((await request(app).get('/api/nope')).headers['cache-control']).toBe('no-store');
  });

  it('does not advertise the framework', async () => {
    const res = await request(makeApp().app).get('/api/health');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});

describe('GET /api/ready', () => {
  it('returns 200 when every dependency answers', async () => {
    const res = await request(makeApp([up]).app).get('/api/ready');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ready', checks: { mongo: 'up' } });
  });

  it('returns 503 naming the failed dependency, without leaking its error', async () => {
    const res = await request(makeApp([up, down]).app).get('/api/ready');
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: 'SERVICE_UNAVAILABLE', detail: 'Unavailable: redis' });
    expect(JSON.stringify(res.body)).not.toContain('ECONNREFUSED');
  });

  it('reports optional features, and stays ready when one is misconfigured', async () => {
    const { logger } = captureLogger();
    const app = createApp({
      ...testAppConfig,
      logger,
      readinessChecks: [up],
      features: { images: 'misconfigured' },
    });
    const res = await request(app).get('/api/ready');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: 'ready',
      checks: { mongo: 'up' },
      features: { images: 'misconfigured' },
    });
  });

  it('treats a dependency that never answers as down', async () => {
    const hangs: ReadinessCheck = { name: 'mongo', check: () => new Promise(() => undefined) };
    const res = await request(makeApp([hangs]).app).get('/api/ready');
    expect(res.status).toBe(503);
  });
});

describe('request IDs', () => {
  it('returns a generated ID in the X-Request-Id header', async () => {
    const res = await request(makeApp().app).get('/api/health');
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('reuses a safe incoming ID', async () => {
    const res = await request(makeApp().app).get('/api/health').set('X-Request-Id', 'trace-42');
    expect(res.headers['x-request-id']).toBe('trace-42');
  });

  it('puts the ID on the log line and in error responses', async () => {
    const { app, lines } = makeApp();
    const res = await request(app).get('/api/nope').set('X-Request-Id', 'trace-43');
    expect(res.body).toMatchObject({ requestId: 'trace-43' });
    expect(lines.find((line) => line.msg === 'request completed')).toMatchObject({
      requestId: 'trace-43',
    });
  });
});

describe('logging', () => {
  it('redacts credentials from request logs', async () => {
    const { app, lines } = makeApp();
    await request(app)
      .get('/api/ready')
      .set('Authorization', 'Bearer secret-token')
      .set('Cookie', 'refresh=secret-cookie');
    const logged = JSON.stringify(lines);
    expect(logged).not.toContain('secret-token');
    expect(logged).not.toContain('secret-cookie');
    // Not even "[REDACTED]": these headers are not on the logging allow-list at all.
    expect(logged).not.toMatch(/authorization|"cookie"/i);
  });

  it('never logs query strings, which can carry secrets', async () => {
    const { app, lines } = makeApp();
    await request(app).get('/api/nope?token=secret-reset-token');
    const logged = JSON.stringify(lines);
    expect(logged).not.toContain('secret-reset-token');
    expect(lines.find((line) => line.msg === 'request completed')).toMatchObject({
      req: { url: '/api/nope' },
    });
  });

  it('does not log health checks (uptime monitors call them constantly)', async () => {
    const { app, lines } = makeApp();
    await request(app).get('/api/health');
    await request(app).get('/api/health?probe=1');
    expect(lines).toHaveLength(0);
  });
});

describe('error responses', () => {
  it('returns a Problem Details 404 for unknown routes', async () => {
    const res = await request(makeApp().app).get('/api/does-not-exist?token=abc');
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toContain(PROBLEM_CONTENT_TYPE);
    expect(problemDetailsSchema.parse(res.body)).toMatchObject({
      code: 'NOT_FOUND',
      instance: '/api/does-not-exist', // query string dropped: it may hold secrets
    });
  });

  it('returns 400 MALFORMED_JSON for an unparseable body', async () => {
    const res = await request(makeApp().app)
      .post('/api/health')
      .set('Content-Type', 'application/json')
      .send('{"broken":');
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'MALFORMED_JSON' });
  });

  it('returns 413 PAYLOAD_TOO_LARGE above the body limit', async () => {
    const res = await request(makeApp().app)
      .post('/api/health')
      .send({ data: 'x'.repeat(101 * 1024) });
    expect(res.status).toBe(413);
    expect(res.body).toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
  });
});

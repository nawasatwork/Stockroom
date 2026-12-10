import { problemDetailsSchema } from '@stockroom/shared';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp, type AppDependencies } from '../src/app.ts';
import { ACCESS_COOKIE, REFRESH_COOKIE } from '../src/modules/auth/cookies.ts';
import { TEST_APP_ORIGIN, testAppConfig } from './helpers/app-config.ts';
import { captureLogger } from './helpers/capture-logger.ts';

function makeApp(overrides: Partial<AppDependencies> = {}) {
  const { logger, lines } = captureLogger();
  const app = createApp({
    ...testAppConfig,
    logger,
    readinessChecks: [{ name: 'mongo', check: () => Promise.resolve() }],
    ...overrides,
  });
  return { app, lines };
}

/** No route accepts POST yet, so an allowed request ends in 404 and a blocked one in 403. */
const ALLOWED = 404;
const signedIn = `${ACCESS_COOKIE}=a.b.c; theme=dark`;

function codeOf(body: unknown) {
  return problemDetailsSchema.parse(body).code;
}

describe('security headers', () => {
  it('are set on every response, errors included', async () => {
    const { app } = makeApp();
    for (const path of ['/api/health', '/api/nope']) {
      const res = await request(app).get(path);
      expect(res.headers).toMatchObject({
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
        'referrer-policy': 'no-referrer',
      });
    }
  });
});

describe('CSRF protection (ADR 0010)', () => {
  it('never checks safe methods', async () => {
    const res = await request(makeApp().app)
      .get('/api/health')
      .set('Cookie', signedIn)
      .set('Sec-Fetch-Site', 'cross-site');
    expect(res.status).toBe(200);
  });

  it('allows same-origin browser requests', async () => {
    const res = await request(makeApp().app)
      .post('/api/x')
      .set('Cookie', signedIn)
      .set('Sec-Fetch-Site', 'same-origin');
    expect(res.status).toBe(ALLOWED);
  });

  it.each(['cross-site', 'same-site', 'none'])('rejects Sec-Fetch-Site: %s', async (site) => {
    const res = await request(makeApp().app)
      .post('/api/x')
      .set('Cookie', signedIn)
      .set('Sec-Fetch-Site', site);
    expect(res.status).toBe(403);
    expect(codeOf(res.body)).toBe('CSRF_REJECTED');
  });

  it('rejects cross-site requests even without cookies when the browser says so', async () => {
    const res = await request(makeApp().app).delete('/api/x').set('Sec-Fetch-Site', 'cross-site');
    expect(res.status).toBe(403);
  });

  it('falls back to Origin when Sec-Fetch-Site is missing', async () => {
    const { app } = makeApp();
    const ours = await request(app)
      .post('/api/x')
      .set('Cookie', signedIn)
      .set('Origin', TEST_APP_ORIGIN);
    expect(ours.status).toBe(ALLOWED);
    const theirs = await request(app)
      .post('/api/x')
      .set('Cookie', signedIn)
      .set('Origin', 'https://evil.example');
    expect(theirs.status).toBe(403);
  });

  it('allows non-browser clients that carry no sign-in cookies', async () => {
    const res = await request(makeApp().app).post('/api/x').set('Cookie', 'theme=dark');
    expect(res.status).toBe(ALLOWED);
  });

  it.each([ACCESS_COOKIE, REFRESH_COOKIE])(
    'rejects requests with %s but no origin information',
    async (cookie) => {
      const res = await request(makeApp().app).patch('/api/x').set('Cookie', `${cookie}=v`);
      expect(res.status).toBe(403);
    },
  );

  it('logs the rejection with its reason', async () => {
    const { app, lines } = makeApp();
    await request(app).post('/api/x').set('Cookie', signedIn).set('Sec-Fetch-Site', 'cross-site');
    expect(lines.find((l) => l.msg === 'CSRF check rejected request')).toMatchObject({
      csrf: { reason: 'sec-fetch-site=cross-site' },
    });
  });
});

describe('JSON-only bodies', () => {
  it('rejects a form-encoded body with 415', async () => {
    const res = await request(makeApp().app)
      .post('/api/x')
      .set('Sec-Fetch-Site', 'same-origin')
      .type('form')
      .send('a=1');
    expect(res.status).toBe(415);
    expect(codeOf(res.body)).toBe('UNSUPPORTED_MEDIA_TYPE');
  });

  it('rejects text/plain, the other content type HTML forms can send', async () => {
    const res = await request(makeApp().app)
      .post('/api/x')
      .set('Content-Type', 'text/plain')
      .send('{"a":1}');
    expect(res.status).toBe(415);
  });

  it('accepts JSON, with or without a charset', async () => {
    const res = await request(makeApp().app)
      .post('/api/x')
      .set('Content-Type', 'application/json; charset=utf-8')
      .send('{"a":1}');
    expect(res.status).toBe(ALLOWED);
  });

  it('accepts requests without a body', async () => {
    const res = await request(makeApp().app).post('/api/x');
    expect(res.status).toBe(ALLOWED);
  });
});

describe('request log contents', () => {
  async function loggedRequest(trustProxy: AppDependencies['trustProxy'] = 'loopback') {
    const { app, lines } = makeApp({ trustProxy });
    await request(app)
      .get('/api/nope?token=secret')
      .set('User-Agent', 'test-agent')
      .set('Cookie', signedIn)
      .set('X-Forwarded-For', '203.0.113.7')
      .set('X-Vercel-Proxy-Signature', 'Bearer abc')
      .set('Forwarded', 'for=203.0.113.7;sig=abc')
      .set('X-Vercel-IP-City', 'Islamabad')
      .set('X-Vercel-IP-Latitude', '33.6');
    const line = lines.find((l) => l.msg === 'request completed');
    if (line === undefined) throw new Error('no request log line');
    return line as unknown as {
      req: { url: string; ip: string; headers: Record<string, string> };
      res: Record<string, unknown>;
    };
  }

  it('keeps only allow-listed headers', async () => {
    const { req } = await loggedRequest();
    expect(Object.keys(req.headers).sort()).toEqual(['user-agent']);
    expect(JSON.stringify(req)).not.toMatch(/Bearer|Islamabad|33\.6|sig=|a\.b\.c/);
  });

  it('never logs the query string or response headers', async () => {
    const { req, res } = await loggedRequest();
    expect(req.url).toBe('/api/nope');
    expect(res).toEqual({ statusCode: 404 });
  });

  it('logs the client IP from X-Forwarded-For only when the proxy is trusted', async () => {
    // supertest connects over loopback, so "loopback" trusts it like the Vite proxy.
    expect((await loggedRequest('vercel')).req.ip).toBe('203.0.113.7');
    expect((await loggedRequest('loopback')).req.ip).toBe('203.0.113.7');
    expect((await loggedRequest('none')).req.ip).not.toBe('203.0.113.7');
  });
});

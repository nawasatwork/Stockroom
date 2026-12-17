// What really goes over the wire to Sentry (ADR 0031): a small server stands in for it and
// keeps the raw bytes, so nothing the SDK adds behind our back can stay unseen.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hostname } from 'node:os';
import express, { Router } from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createErrorReports, type ErrorReports } from '../src/lib/error-reports.ts';
import { serviceUnavailableError } from '../src/lib/errors.ts';
import { createLogger } from '../src/lib/logger.ts';
import { errorHandler } from '../src/middleware/error-handler.ts';
import { requestContext, requestLogging } from '../src/middleware/request-logging.ts';

let sentry: Server;
let bodies: string[];
let reports: ErrorReports;

beforeEach(async () => {
  bodies = [];
  sentry = createServer((req, res) => {
    let body = `${req.url ?? ''}\n${JSON.stringify(req.headers)}\n`;
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => (body += chunk));
    req.on('end', () => {
      bodies.push(body);
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => sentry.listen(0, resolve));
  const { port } = sentry.address() as AddressInfo;
  reports = createErrorReports({
    dsn: `http://publickey@localhost:${String(port)}/1`,
    release: 'abc123',
    environment: 'test',
  });
});

afterEach(() => {
  sentry.closeAllConnections();
  sentry.close();
});

function logger() {
  return createLogger(
    { level: 'info', pretty: false, onErrorLogged: reports.onErrorLogged },
    { write: () => undefined },
  );
}

function appThatThrows(error: () => Error) {
  const app = express();
  app.use(requestLogging(logger()));
  app.use(requestContext());
  app.use(express.json());
  const inner = Router({ mergeParams: true });
  inner.post('/products/:productId', () => {
    throw error();
  });
  app.use('/api', Router().use('/orgs/:orgId', inner));
  app.use(errorHandler);
  return app;
}

/** The event itself: the third line of the envelope, after the two header lines of ours. */
const eventOf = (body: string | undefined) =>
  JSON.parse(body?.split('\n').at(-1) ?? '') as {
    exception: { values: { type: string; value: string; stacktrace: { frames: object[] } }[] };
    tags: Record<string, string>;
  };

describe('error reports', () => {
  it('say what broke and where, and nothing about anyone', async () => {
    const secrets = {
      email: 'grace@example.com',
      customer: 'Grace Hopper',
      apiKey: 'srk_4fQ8zL2mN7vX1cR9tY3wB6kD',
      password: 'correct-horse',
      cookie: 'cookie-value-1',
      query: 'query-value-1',
      body: 'body-value-1',
      agent: 'agent-value-1',
      ip: '203.0.113.9',
      orgId: '6b211bc414ce2de3a1784dfb',
      productId: '6b211bc414ce2de3a1784dfc',
    };
    const app = appThatThrows(() => {
      const cause = new Error(`mongodb://root:${secrets.password}@db refused ${secrets.ip}`);
      const error = new Error(
        `dup key: { name: "${secrets.customer}" } ${secrets.email} ${secrets.apiKey}`,
        { cause },
      );
      return Object.assign(error, { customer: secrets.customer });
    });

    const res = await request(app)
      .post(`/api/orgs/${secrets.orgId}/products/${secrets.productId}?q=${secrets.query}`)
      .set('Cookie', `sid=${secrets.cookie}`)
      .set('Authorization', `Bearer ${secrets.apiKey}`)
      .set('User-Agent', secrets.agent)
      .set('X-Forwarded-For', secrets.ip)
      .set('X-Request-Id', 'req-1')
      .send({ note: secrets.body });
    expect(res.status).toBe(500);
    await reports.settle();

    expect(bodies).toHaveLength(1);
    for (const secret of [...Object.values(secrets), hostname()]) {
      expect(bodies[0]).not.toContain(secret);
    }
    const event = eventOf(bodies[0]);
    expect(event).toMatchObject({
      release: 'abc123',
      environment: 'test',
      tags: {
        request_id: 'req-1',
        route: 'POST /api/orgs/:…/products/:productId',
        status: '500',
      },
    });
    expect(event.exception.values.map(({ value }) => value).sort()).toEqual([
      '[address] refused [ip]',
      'dup key: { name: [text] } [email] [secret]',
    ]);
    expect(JSON.stringify(event.exception)).toContain('error-reports.test.ts');
  });

  it('include the reason behind a 503', async () => {
    const error = serviceUnavailableError('Try again');
    error.cause = new Error('Redis is gone');
    await request(appThatThrows(() => error)).post('/api/orgs/1/products/2');
    await reports.settle();
    expect(bodies[0]).toContain('Redis is gone');
  });

  it('are not sent for warnings, or for an error line without an error', async () => {
    const log = logger();
    log.warn({ err: new Error('a wrong password') }, 'warned');
    log.error({ problems: ['SENTRY_DSN: wrong'] }, 'misconfigured');
    await reports.settle();
    expect(bodies).toEqual([]);
  });

  it('name the job that failed', async () => {
    logger()
      .child({ job: { id: 'j1', type: 'email.send' } })
      .error({ err: new Error('boom') }, 'Job failed for good');
    await reports.settle();
    expect(eventOf(bodies[0]).tags).toEqual({ job: 'email.send', job_id: 'j1' });
  });

  it('never get in the way when Sentry is down', async () => {
    sentry.closeAllConnections();
    await new Promise((resolve) => sentry.close(resolve));
    const res = await request(appThatThrows(() => new Error('boom'))).post(
      '/api/orgs/1/products/2',
    );
    expect(res.status).toBe(500);
    await reports.settle();
  });
});

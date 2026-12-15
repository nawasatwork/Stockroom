// The error handler on a minimal app with routes that throw on purpose, so every branch
// can be exercised without adding test-only routes to the real application.
import { problemDetailsSchema } from '@stockroom/shared';
import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AppError } from '../src/lib/errors.ts';
import { errorHandler } from '../src/middleware/error-handler.ts';
import { requestContext, requestLogging } from '../src/middleware/request-logging.ts';
import { captureLogger } from './helpers/capture-logger.ts';

function appThatThrows(error: unknown) {
  const { logger, lines } = captureLogger();
  const app = express();
  app.use(requestLogging(logger));
  app.use(requestContext());
  // async handler: Express 5 must forward the rejection to the error handler by itself.
  app.get('/boom', async () => {
    await Promise.resolve();
    throw error;
  });
  app.use(errorHandler);
  return { app, lines };
}

describe('errorHandler', () => {
  it('maps an AppError to its own status, code and detail', async () => {
    const error = new AppError(404, 'NOT_FOUND', 'Not found', { detail: 'No such product' });
    const res = await request(appThatThrows(error).app).get('/boom');
    expect(res.status).toBe(404);
    expect(problemDetailsSchema.parse(res.body)).toMatchObject({
      code: 'NOT_FOUND',
      detail: 'No such product',
    });
  });

  it('maps a ZodError to 400 with one entry per invalid field', async () => {
    const result = z.object({ price: z.int(), sku: z.string() }).safeParse({ price: 1.5 });
    const res = await request(appThatThrows(result.error).app).get('/boom');
    const problem = problemDetailsSchema.parse(res.body);
    expect(res.status).toBe(400);
    expect(problem.code).toBe('VALIDATION_FAILED');
    expect(problem.errors?.map((e) => e.path).sort()).toEqual(['price', 'sku']);
  });

  it('hides the message and stack of unexpected errors from the client', async () => {
    const { app, lines } = appThatThrows(new Error('connect ECONNREFUSED 10.0.0.5:27017'));
    const res = await request(app).get('/boom');

    expect(res.status).toBe(500);
    expect(problemDetailsSchema.parse(res.body).code).toBe('INTERNAL_ERROR');
    expect(JSON.stringify(res.body)).not.toContain('ECONNREFUSED');
    expect(JSON.stringify(res.body)).not.toContain('at ');

    // ...but the full error, with stack, is in the logs at error level (50).
    const line = lines.find((l) => l.msg === 'request errored');
    expect(line).toMatchObject({
      level: 50,
      err: { message: 'connect ECONNREFUSED 10.0.0.5:27017' },
    });
  });

  it('handles non-Error values being thrown', async () => {
    const res = await request(appThatThrows('a plain string').app).get('/boom');
    expect(res.status).toBe(500);
    expect(problemDetailsSchema.parse(res.body).code).toBe('INTERNAL_ERROR');
  });
});

// The ONLY place in the API that writes error responses (ADR 0004). Route handlers throw;
// Express 5 forwards errors from async handlers here automatically.
import {
  ErrorCode,
  PROBLEM_CONTENT_TYPE,
  problemTypeUrl,
  type ProblemDetails,
} from '@stockroom/shared';
import type { ErrorRequestHandler, Request, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { AppError, notFoundError } from '../lib/errors.ts';
import { withoutQuery } from '../lib/url.ts';

/** Registered after all routes: any request that reaches it matched no route. */
export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(notFoundError(`No route for ${req.method} ${pathOf(req)}`));
};

export const errorHandler: ErrorRequestHandler = (error: unknown, req, res, next) => {
  // If the response has already started streaming, we cannot send a new status code.
  // Express's built-in handler then closes the connection, which is the best option left.
  if (res.headersSent) {
    next(error);
    return;
  }

  const problem = toProblem(error, req);

  // 5xx means a bug or an outage: attach the error so pino-http's summary line for this
  // request includes the full error and stack trace (logged at "error" level).
  // 4xx are client mistakes and are logged as warnings without a stack.
  if (problem.status >= 500) {
    res.err = error instanceof Error ? error : new Error(String(error));
  }

  if (error instanceof AppError && error.retryAfterSeconds !== undefined) {
    res.setHeader('Retry-After', String(error.retryAfterSeconds));
  }

  res.status(problem.status).type(PROBLEM_CONTENT_TYPE).json(problem);
};

function toProblem(error: unknown, req: Request): ProblemDetails {
  const base = { instance: pathOf(req), requestId: req.id as string };

  if (error instanceof AppError) {
    return {
      ...base,
      type: problemTypeUrl(error.code),
      title: error.title,
      status: error.status,
      code: error.code,
      ...(error.detail !== undefined && { detail: error.detail }),
      ...(error.errors !== undefined && { errors: [...error.errors] }),
    };
  }

  // A zod schema rejected the input: report which fields failed and why.
  if (error instanceof ZodError) {
    return {
      ...base,
      type: problemTypeUrl(ErrorCode.VALIDATION_FAILED),
      title: 'Validation failed',
      status: 400,
      code: ErrorCode.VALIDATION_FAILED,
      detail: 'The request is invalid. See `errors` for each problem.',
      errors: error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    };
  }

  // Errors from express.json(), the body parser, carry a `type` string.
  const bodyParserType = bodyParserErrorType(error);
  if (bodyParserType === 'entity.parse.failed') {
    return {
      ...base,
      type: problemTypeUrl(ErrorCode.MALFORMED_JSON),
      title: 'Malformed JSON',
      status: 400,
      code: ErrorCode.MALFORMED_JSON,
      detail: 'The request body is not valid JSON.',
    };
  }
  if (bodyParserType === 'entity.too.large') {
    return {
      ...base,
      type: problemTypeUrl(ErrorCode.PAYLOAD_TOO_LARGE),
      title: 'Payload too large',
      status: 413,
      code: ErrorCode.PAYLOAD_TOO_LARGE,
      detail: 'The request body exceeds the size limit.',
    };
  }

  // Anything else is unexpected. The client gets no details: the message or stack could
  // reveal internals (file paths, query shapes, library versions). The requestId lets us
  // find the full error in the logs.
  return {
    ...base,
    type: problemTypeUrl(ErrorCode.INTERNAL_ERROR),
    title: 'Internal server error',
    status: 500,
    code: ErrorCode.INTERNAL_ERROR,
    detail: 'An unexpected error occurred. Quote the requestId if you report it.',
  };
}

function bodyParserErrorType(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'type' in error) {
    return typeof error.type === 'string' ? error.type : undefined;
  }
  return undefined;
}

/** The request path without its query string (see withoutQuery for why). */
function pathOf(req: Request): string {
  return withoutQuery(req.originalUrl);
}

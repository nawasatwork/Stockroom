import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';
import type { Logger } from 'pino';
import { pinoHttp } from 'pino-http';
import { runWithRequestContext } from '../lib/request-context.ts';
import { withoutQuery } from '../lib/url.ts';

export const REQUEST_ID_HEADER = 'X-Request-Id';

// Letters, digits, "-" and "_", at most 64 characters. Anything else is replaced.
const SAFE_REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Reuses the caller's request ID if it is safe, so one ID can follow a request across
 * systems; otherwise generates a new one.
 *
 * Why validate? The ID is written into every log line. An unchecked value could be huge,
 * or contain newlines or control characters that forge fake log entries.
 */
export function resolveRequestId(incoming: string | string[] | undefined): string {
  if (typeof incoming === 'string' && SAFE_REQUEST_ID.test(incoming)) return incoming;
  return randomUUID();
}

/** Paths that are called constantly by uptime monitors; logging them is only noise. */
const UNLOGGED_PATHS = new Set(['/api/health']);

/**
 * pino-http: assigns the request ID, creates `req.log` (a child logger carrying it),
 * and writes one summary line when each response finishes.
 */
export function requestLogging(logger: Logger): RequestHandler {
  return pinoHttp({
    logger,
    genReqId: (req, res) => {
      const id = resolveRequestId(req.headers['x-request-id']);
      res.setHeader(REQUEST_ID_HEADER, id);
      return id;
    },
    // quietReqLogger: `req.log` adds only `requestId` to each line, instead of repeating the
    // whole request (headers included) on every line. The full request appears once, on the
    // summary line. (pino-http only adds the top-level ID field when this is on.)
    quietReqLogger: true,
    customAttributeKeys: { reqId: 'requestId' },
    // 5xx (our fault) is an error; 4xx (client's fault) a warning; the rest is info.
    customLogLevel: (_req, res, error) => {
      if (error !== undefined || res.statusCode >= 500) return 'error';
      if (res.statusCode >= 400) return 'warn';
      return 'info';
    },
    autoLogging: { ignore: (req) => UNLOGGED_PATHS.has(withoutQuery(req.url)) },
    serializers: { req: serializeRequestWithoutQuery },
  });
}

/** The shape pino's standard request serializer produces (the parts we change). */
interface SerializedRequest {
  url: string;
  query?: unknown;
  [key: string]: unknown;
}

/**
 * pino's standard request serializer logs the full URL and the parsed query object.
 * Query strings can carry secrets, so we log the path only and drop `query` entirely.
 * (pino-http passes us the output of the standard serializer.)
 */
function serializeRequestWithoutQuery(req: SerializedRequest): Record<string, unknown> {
  const safe: Record<string, unknown> = { ...req, url: withoutQuery(req.url) };
  delete safe.query;
  return safe;
}

/**
 * Makes the request ID and logger available through AsyncLocalStorage for the rest of
 * the request. Must be registered right after `requestLogging`.
 */
export const requestContext: RequestHandler = (req, _res, next) => {
  // genReqId above always returns a string.
  runWithRequestContext({ requestId: req.id as string, log: req.log }, next);
};

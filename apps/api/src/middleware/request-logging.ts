import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';
import type { Logger } from 'pino';
import { pinoHttp } from 'pino-http';
import { runWithRequestContext, type RequestContext } from '../lib/request-context.ts';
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
    serializers: { req: serializeRequest, res: serializeResponse },
  });
}

/**
 * The only request headers that reach the logs. An allow-list, not a deny-list: on 2026-12-10
 * production logs were found carrying Vercel's proxy signature and the caller's city and
 * coordinates, headers we never chose to log. Anything not listed here is dropped, so a new
 * header added by a proxy or browser can never leak by default.
 */
export const LOGGED_REQUEST_HEADERS: readonly string[] = [
  'user-agent',
  'content-type',
  'content-length',
  'accept',
  'origin',
  'sec-fetch-site',
  'x-request-id',
];

/** What pino-http hands the serializer: pino's standard shape plus the raw request. */
interface SerializedRequest {
  id: unknown;
  method: string;
  url: string;
  headers: Record<string, unknown>;
  raw: { ip?: string | undefined };
}

/**
 * Logs: request ID, method, path (never the query string: it can carry secrets), the
 * allow-listed headers, and the client IP as Express resolved it (`trust proxy`, ADR 0013).
 * The TCP peer address and port are dropped: behind a proxy they are the proxy's.
 */
function serializeRequest(req: SerializedRequest): Record<string, unknown> {
  const headers: Record<string, unknown> = {};
  for (const name of LOGGED_REQUEST_HEADERS) {
    if (req.headers[name] !== undefined) headers[name] = req.headers[name];
  }
  return { id: req.id, method: req.method, url: withoutQuery(req.url), ip: req.raw.ip, headers };
}

/** Responses: the status code is what matters; headers (Set-Cookie!) stay out of logs. */
function serializeResponse(res: { statusCode: number }): Record<string, unknown> {
  return { statusCode: res.statusCode };
}

/**
 * Makes the request ID, the logger and the way to wake a worker available through
 * AsyncLocalStorage for the rest of the request. Must be registered right after
 * `requestLogging`.
 */
export function requestContext(ringJob?: RequestContext['ringJob']): RequestHandler {
  return (req, _res, next) => {
    // genReqId above always returns a string.
    runWithRequestContext(
      {
        requestId: req.id as string,
        log: req.log,
        ip: req.ip ?? '',
        userAgent: (req.get('user-agent') ?? '').slice(0, 512),
        ...(ringJob === undefined ? {} : { ringJob }),
      },
      next,
    );
  };
}

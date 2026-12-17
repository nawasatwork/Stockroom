// Sends unexpected errors to Sentry (ADR 0031): Vercel forgets our logs after an hour.
//
// It listens to the logger. Everything that is our fault is already logged at error level
// with its error (a 5xx answer, a job that failed for good, a maintenance step), so no code
// has to remember to report as well, and a new feature is covered from its first day.
import { waitUntil } from '@vercel/functions';
import { allowedEvent, createReportLimit } from '@stockroom/shared';
import type { Request } from 'express';
import type { Env } from '../config/env.ts';

export interface ErrorReportsConfig {
  dsn: string;
  /** The commit that is running. */
  release?: string | undefined;
  environment?: string | undefined;
}

export interface ErrorReports {
  /** Called by the logger for each line at error level. Never throws, never waits. */
  onErrorLogged: (details: unknown, bindings: Record<string, unknown>) => void;
  /** Resolves once everything reported so far is sent (or given up on). */
  settle: () => Promise<void>;
}

const SEND_TIMEOUT_MS = 2000;

export function createErrorReports(config: ErrorReportsConfig): ErrorReports {
  const mayReport = createReportLimit();
  const pending = new Set<Promise<void>>();
  let sender: Promise<Sender> | undefined;

  async function send(error: Error, tags: Record<string, string>): Promise<void> {
    sender ??= createSender(config);
    await (
      await sender
    )(error, tags);
  }

  return {
    onErrorLogged(details, bindings) {
      const error = errorIn(details);
      if (error === undefined || !mayReport(error)) return;
      const promise = send(error, tagsOf(details, bindings))
        // Not through the logger: that would report the failed report.
        .catch((cause: unknown) => {
          console.error('Error report not sent:', cause instanceof Error ? cause.name : 'unknown');
        })
        .finally(() => pending.delete(promise));
      pending.add(promise);
      // Vercel may freeze the instance after the response: this keeps it until we are done.
      waitUntil(promise);
    },
    async settle() {
      await Promise.all(pending);
    },
  };
}

/** From SENTRY_DSN; null when off or misconfigured. */
export function errorReportsFromSetting(
  env: Pick<Env, 'ERROR_REPORTS' | 'VERCEL_GIT_COMMIT_SHA' | 'VERCEL_ENV' | 'NODE_ENV'>,
): ErrorReports | null {
  if (env.ERROR_REPORTS.status !== 'on') return null;
  return createErrorReports({
    dsn: env.ERROR_REPORTS.dsn,
    release: env.VERCEL_GIT_COMMIT_SHA,
    environment: env.VERCEL_ENV ?? env.NODE_ENV,
  });
}

type Sender = (error: Error, tags: Record<string, string>) => Promise<void>;

/**
 * Loads the SDK at the first error only: it takes about a tenth of a second, which every
 * cold start would pay for. A client of our own instead of Sentry.init(), which would hook
 * into the whole process and collect much more than we want.
 */
async function createSender({ dsn, release, environment }: ErrorReportsConfig): Promise<Sender> {
  const { NodeClient, Scope, defaultStackParser, linkedErrorsIntegration, makeNodeTransport } =
    await import('@sentry/node');
  const client = new NodeClient({
    dsn,
    release,
    environment,
    transport: makeNodeTransport,
    stackParser: defaultStackParser,
    // The error's `cause` too: for "Service unavailable" it is the part that says why.
    integrations: [linkedErrorsIntegration()],
    sendClientReports: false,
    beforeSend: (event) => allowedEvent(event, event.tags as Record<string, string>),
  });
  // One scope to start the client; each error gets its own, so none inherits another's tags.
  const base = new Scope();
  base.setClient(client);
  client.init();

  return async (error, tags) => {
    const scope = base.clone();
    scope.setTags(tags);
    scope.captureException(error);
    await client.flush(SEND_TIMEOUT_MS);
  };
}

function errorIn(details: unknown): Error | undefined {
  if (details instanceof Error) return details;
  if (!isRecord(details)) return undefined;
  return details.err instanceof Error ? details.err : undefined;
}

/** Where it happened, in words that hold nobody's data. */
function tagsOf(details: unknown, bindings: Record<string, unknown>): Record<string, string> {
  const tags: Record<string, string> = {};
  if (typeof bindings.requestId === 'string') tags.request_id = bindings.requestId;
  if (isRecord(bindings.job)) {
    if (typeof bindings.job.type === 'string') tags.job = bindings.job.type;
    if (typeof bindings.job.id === 'string') tags.job_id = bindings.job.id;
  }
  if (!isRecord(details)) return tags;
  if (typeof details.task === 'string') tags.task = details.task;
  if (isRecord(details.res) && typeof details.res.statusCode === 'number') {
    // pino-http's line about a finished request. Node's response knows its request.
    tags.status = String(details.res.statusCode);
    if (isRecord(details.res.req)) tags.route = routeOf(details.res.req as unknown as Request);
  }
  return tags;
}

/** The parts of an address that are ours. Anything else in front of a route is an id. */
const OUR_WORDS = new Set(['api', 'v1', 'orgs', 'shop']);

/**
 * "PATCH /api/orgs/:…/products/:productId": the pattern, never the address. Express gives
 * the pattern only for the last router, so the part before it is checked word by word.
 */
export function routeOf(req: Pick<Request, 'method' | 'originalUrl' | 'route'>): string {
  const route = req.route as { path?: unknown } | undefined;
  if (typeof route?.path !== 'string') return `${req.method} (no route)`;
  const own = route.path.split('/').filter(Boolean);
  const all = (req.originalUrl.split('?', 1)[0] ?? '').split('/').filter(Boolean);
  const before = all
    .slice(0, Math.max(0, all.length - own.length))
    .map((word) => (OUR_WORDS.has(word) ? word : ':…'));
  return `${req.method} /${[...before, ...own].join('/')}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

// Reports errors in a visitor's browser (ADR 0031): without this nobody ever hears of them.
// What may be sent is decided in one place for API and dashboard: @stockroom/shared.
import { allowedEvent, createReportLimit } from '@stockroom/shared';
import { ApiError, UserFacingError } from './api-error.ts';

export interface ErrorReportsConfig {
  /** The project's address at Sentry. Undefined: errors are not reported. */
  dsn: string | undefined;
  release?: string | undefined;
  /** The pattern of the page's address, such as "/orgs/:orgId/orders". Never the address. */
  route: () => string;
}

/** Network trouble on the visitor's side. Each browser has its own words for it. */
const NO_CONNECTION =
  /^(Failed to fetch|Load failed|NetworkError when attempting to fetch resource\.)$/;

/**
 * Only what is our mistake. An ApiError is an answer: if it is our fault, the API has
 * reported it already, with more to go on.
 */
export function isWorthReporting(error: unknown): error is Error {
  if (!(error instanceof Error)) return false;
  if (error instanceof ApiError || error instanceof UserFacingError) return false;
  return error.name !== 'AbortError' && !NO_CONNECTION.test(error.message);
}

export function createErrorReporter(
  { dsn, release, route }: ErrorReportsConfig,
  load: typeof loadSender = loadSender,
): (error: unknown) => void {
  if (dsn === undefined || dsn === '') return () => undefined;
  const mayReport = createReportLimit();
  // React, the router and the window can each hand us the same error.
  const seen = new WeakSet<Error>();
  let sender: Promise<Sender> | undefined;

  return (error) => {
    if (!isWorthReporting(error) || seen.has(error)) return;
    seen.add(error);
    if (!mayReport(error)) return;
    const tags = { route: route() };
    sender ??= load(dsn, release);
    sender
      .then((send) => {
        send(error, tags);
      })
      // Blocked by the visitor's ad blocker, or offline. They can't do anything about it.
      .catch(() => {
        sender = undefined;
      });
  };
}

type Sender = (error: Error, tags: Record<string, string>) => void;

/** The SDK is its own file, loaded at the first error: most visitors never download it. */
async function loadSender(dsn: string, release: string | undefined): Promise<Sender> {
  const { BrowserClient, Scope, defaultStackParser, linkedErrorsIntegration, makeFetchTransport } =
    await import('@sentry/browser');
  const client = new BrowserClient({
    dsn,
    release,
    environment: 'browser',
    transport: makeFetchTransport,
    stackParser: defaultStackParser,
    integrations: [linkedErrorsIntegration()],
    sendClientReports: false,
    beforeSend: (event) => allowedEvent(event, event.tags as Record<string, string>),
  });
  const base = new Scope();
  base.setClient(client);
  client.init();
  return (error, tags) => {
    const scope = base.clone();
    scope.setTags(tags);
    scope.captureException(error);
  };
}

/** "/orgs/:orgId/orders/:orderId" from the router's matches. */
export function routePattern(matches: readonly { route: { path?: string } }[]): string {
  const parts = matches.flatMap(({ route }) => (route.path ?? '').split('/').filter(Boolean));
  return `/${parts.join('/')}`;
}

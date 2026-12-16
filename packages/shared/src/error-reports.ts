// What may leave the system in an error report (ADR 0031). Used by the API and the
// dashboard, so there is one answer to "what does Sentry get to see?".
//
// The SDK fills its events with cookies, headers, addresses, variables and the machine's
// name. We don't remove those one by one, because the next version adds another: we build a
// new event from the few things we want, and everything else is gone.

const MAX_MESSAGE = 500;

/**
 * The text without the parts that could be someone's data. Error messages quote what went
 * wrong: the email that was already taken, the password in a connection address.
 */
export function redactText(text: string): string {
  return (
    text
      // Anything in double quotes: databases and JSON.parse quote values that way. A quote
      // that never closes hides the rest.
      .replace(/"(?:[^"\\]|\\.)*(?:"|$)/gs, '[text]')
      .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[address]')
      .replace(/[^\s@<>()[\]{},;:='`]+@[^\s@<>()[\]{},;:='`]+/g, '[email]')
      // Keys, tokens and ids are long and contain a digit; names of classes don't.
      .replace(/\b(?=[\w-]*\d)[\w-]{20,}/g, '[secret]')
      .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '[ip]')
      .replace(/(?<![\w:])(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}(?![\w:])/gi, '[ip]')
      .slice(0, MAX_MESSAGE)
  );
}

interface Frame {
  filename?: string;
  function?: string;
  lineno?: number;
  colno?: number;
  in_app?: boolean;
}

interface ReportedError {
  type?: string;
  value?: string;
  stacktrace?: { frames?: Frame[] };
}

/** The parts of Sentry's event we know about. Its own type has many more. */
export interface ErrorEvent {
  type: undefined;
  event_id?: string;
  timestamp?: number;
  platform?: string;
  release?: string;
  environment?: string;
  exception?: { values?: ReportedError[] };
  tags?: Record<string, string>;
}

/** A new event with only what is listed here. `tags` are ours, already free of data. */
export function allowedEvent(
  event: Omit<ErrorEvent, 'type' | 'tags'>,
  tags: Record<string, string>,
): ErrorEvent {
  return {
    type: undefined,
    ...defined({
      event_id: event.event_id,
      timestamp: event.timestamp,
      platform: event.platform,
      release: event.release,
      environment: event.environment,
    }),
    exception: { values: (event.exception?.values ?? []).map(allowedError) },
    tags,
  };
}

function allowedError({ type, value, stacktrace }: ReportedError): ReportedError {
  return {
    type: redactText(type ?? 'Error'),
    value: redactText(value ?? ''),
    stacktrace: {
      frames: (stacktrace?.frames ?? []).map((frame) =>
        defined({
          filename: frame.filename?.split(/[?#]/, 1)[0],
          function: frame.function,
          lineno: frame.lineno,
          colno: frame.colno,
          in_app: frame.in_app,
        }),
      ),
    },
  };
}

type Defined<T> = { [K in keyof T]?: Exclude<T[K], undefined> };

function defined<T extends object>(fields: T): Defined<T> {
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  ) as Defined<T>;
}

const HOUR_MS = 60 * 60 * 1000;
export const SAME_ERROR_PER_HOUR = 10;
/** Different errors remembered at once. More than this is one problem with many texts. */
export const ERRORS_REMEMBERED = 100;

/**
 * "May this one be sent?" The same error at most 10 times an hour, so one bad deploy
 * doesn't use up the month (5,000 on the free plan).
 */
export function createReportLimit(now: () => number = Date.now): (error: Error) => boolean {
  let hour = now();
  const sent = new Map<string, number>();
  return (error) => {
    if (now() - hour >= HOUR_MS) {
      hour = now();
      sent.clear();
    }
    // The line where it happened, and its text without the values that differ each time.
    const place = /\n\s+at .*|\n.*@.*/.exec(error.stack ?? '')?.[0] ?? '';
    const name = `${error.name}:${redactText(error.message)}:${place}`;
    const count = sent.get(name) ?? 0;
    if (count >= SAME_ERROR_PER_HOUR) return false;
    if (count === 0 && sent.size >= ERRORS_REMEMBERED) return false;
    sent.set(name, count + 1);
    return true;
  };
}

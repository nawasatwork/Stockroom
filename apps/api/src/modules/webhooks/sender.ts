// The HTTP call to a shop's endpoint (ADR 0024 §3, §6): one POST to an address we don't
// trust. Public addresses only, no redirects, 10 seconds in all, and only the first 1 kB
// of the answer is read.
//
// node:https and not fetch: the address must be checked by the socket's own lookup, and
// Node's fetch has no place to put one.
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import {
  AddressNotAllowedError,
  publicOnlyLookup,
  resolvePublic,
  type Resolver,
} from '../../lib/public-address.ts';

export const WEBHOOK_TIMEOUT_MS = 10_000;
export const MAX_RESPONSE_BYTES = 1024;

export interface SendResult {
  /** Null when there was no answer; then `error` says why. */
  statusCode: number | null;
  error: string | null;
  response: string;
  durationMs: number;
}

export interface WebhookSender {
  /** What is wrong with this address, or null. A quick answer; `send` checks for itself. */
  problemWith(url: string): Promise<string | null>;
  /** Never throws: a failed call is a result like any other. */
  send(url: string, body: string, headers: Record<string, string>): Promise<SendResult>;
}

export function createWebhookSender({
  allowPrivate = false,
  resolve,
  timeoutMs = WEBHOOK_TIMEOUT_MS,
}: {
  /** Development only: http, any port, and this machine (WEBHOOKS_ALLOW_PRIVATE). */
  allowPrivate?: boolean;
  /** For tests: what names mean, and how long to wait. */
  resolve?: Resolver;
  timeoutMs?: number;
} = {}): WebhookSender {
  function formProblem(url: URL): string | null {
    if (url.username !== '' || url.password !== '') {
      return 'The address can’t contain a username or password';
    }
    if (allowPrivate) return null;
    if (url.protocol !== 'https:') return 'The address must start with https://';
    // URL drops the port when it is the protocol's own.
    if (url.port !== '') return 'Only the standard port (443) is allowed';
    return null;
  }

  return {
    async problemWith(text) {
      const url = new URL(text);
      const problem = formProblem(url);
      if (problem !== null || allowPrivate) return problem;
      try {
        await resolvePublic(url.hostname, resolve);
        return null;
      } catch (error) {
        return error instanceof AddressNotAllowedError
          ? 'This address is not on the public internet'
          : 'This host name can’t be found';
      }
    },

    async send(text, body, headers) {
      const startedAt = performance.now();
      const result = (outcome: Omit<SendResult, 'durationMs'>): SendResult => ({
        ...outcome,
        durationMs: Math.round(performance.now() - startedAt),
      });
      try {
        const url = new URL(text);
        const problem = formProblem(url);
        if (problem !== null) throw new Error(problem);
        // For an address written as numbers, Node asks no lookup.
        if (!allowPrivate) await resolvePublic(url.hostname, resolve);

        const answer = await post(url, body, headers);
        return result({ statusCode: answer.statusCode, error: null, response: answer.text });
      } catch (error) {
        return result({ statusCode: null, error: describe(error), response: '' });
      }
    },
  };

  function post(
    url: URL,
    body: string,
    headers: Record<string, string>,
  ): Promise<{ statusCode: number; text: string }> {
    const signal = AbortSignal.timeout(timeoutMs);
    const options = {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(body)),
        'user-agent': 'Stockroom-Webhooks/1',
        ...headers,
      },
      signal,
      ...(allowPrivate ? {} : { lookup: publicOnlyLookup(resolve) }),
    };
    return new Promise((done, fail) => {
      let answered = false;
      const onAnswer = (answer: IncomingMessage) => {
        answered = true;
        readStart(answer).then((text) => {
          done({ statusCode: answer.statusCode ?? 0, text });
        }, fail);
      };
      // A new connection every time: a kept one would skip the lookup, and its check.
      const request = url.protocol === 'http:' ? httpRequest : httpsRequest;
      const call = request(url, { ...options, agent: false }, onAnswer);
      call.on('error', (error) => {
        // The time limit also ends a body that never does; the status is already in.
        if (answered) return;
        fail(signal.aborted ? new TimeoutError(timeoutMs) : error);
      });
      call.end(body);
    });
  }
}

class TimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`No answer within ${String(timeoutMs / 1000)} seconds`);
  }
}

/**
 * The first 1 kB as text; the rest is never read. The status has already arrived, so an
 * answer that breaks off or drips on past the time limit still counts as that status.
 */
function readStart(answer: IncomingMessage): Promise<string> {
  return new Promise((done) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const finish = () => {
      done(Buffer.concat(chunks).subarray(0, MAX_RESPONSE_BYTES).toString('utf8'));
      answer.destroy();
    };
    answer.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      size += chunk.length;
      if (size >= MAX_RESPONSE_BYTES) finish();
    });
    answer.on('end', finish);
    answer.on('error', finish);
    answer.on('close', finish);
  });
}

/** Text for the shop's delivery log: the kind of failure, without our own internals. */
function describe(error: unknown): string {
  if (error instanceof AddressNotAllowedError || error instanceof TimeoutError) {
    return error.message;
  }
  const code = (error as { code?: unknown } | null)?.code;
  switch (code) {
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return 'The host name can’t be found';
    case 'ECONNREFUSED':
      return 'The connection was refused';
    case 'ECONNRESET':
    case 'EPIPE':
      return 'The connection was closed before an answer came';
    case 'ETIMEDOUT':
      return 'The connection timed out';
    default:
      // TLS problems have telling codes, such as CERT_HAS_EXPIRED.
      if (typeof code === 'string') return `The connection failed (${code})`;
      return error instanceof Error ? error.message : 'The connection failed';
  }
}

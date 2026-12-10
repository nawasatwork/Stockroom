// Sending email over HTTP with fetch: Mailpit locally, Resend in production (ADR 0014).
// Both have a small JSON API, so no email library or SMTP client is needed.
import type { Env } from '../../config/env.ts';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface Mailer {
  /** Resolves when the provider has accepted the message; throws MailError otherwise. */
  send(message: MailMessage): Promise<void>;
}

export type MailerConfig =
  | { transport: 'mailpit'; from: string; mailpitUrl: string }
  | { transport: 'resend'; from: string; resendApiKey: string };

/** The mailer settings from validated config (parseEnv already checked the combination). */
export function mailerConfigFromEnv(
  env: Pick<Env, 'MAIL_TRANSPORT' | 'MAIL_FROM' | 'MAILPIT_URL' | 'RESEND_API_KEY'>,
): MailerConfig {
  if (env.MAIL_TRANSPORT === 'mailpit') {
    return { transport: 'mailpit', from: env.MAIL_FROM, mailpitUrl: env.MAILPIT_URL };
  }
  if (env.RESEND_API_KEY === undefined) throw new Error('RESEND_API_KEY is not set');
  return { transport: 'resend', from: env.MAIL_FROM, resendApiKey: env.RESEND_API_KEY };
}

/** A provider refused the message or could not be reached. Never contains the API key. */
export class MailError extends Error {
  readonly status: number | undefined;

  constructor(message: string, status?: number, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'MailError';
    this.status = status;
  }
}

/** One attempt, then give up: a hung provider must not hold the function open (ADR 0014). */
export const MAIL_TIMEOUT_MS = 10_000;

export function createMailer(config: MailerConfig, fetchImpl: typeof fetch = fetch): Mailer {
  return config.transport === 'resend'
    ? resendMailer(config.from, config.resendApiKey, fetchImpl)
    : mailpitMailer(config.from, config.mailpitUrl, fetchImpl);
}

/** Resend: https://resend.com/docs/api-reference/emails/send-email */
function resendMailer(from: string, apiKey: string, fetchImpl: typeof fetch): Mailer {
  return {
    async send(message) {
      const res = await post(fetchImpl, 'https://api.resend.com/emails', {
        headers: { Authorization: `Bearer ${apiKey}` },
        body: {
          from,
          to: [message.to],
          subject: message.subject,
          text: message.text,
          html: message.html,
        },
      });
      if (!res.ok) {
        // Resend's error body names the error type (e.g. "validation_error"). Only that is
        // kept: its message can quote the recipient's address, which logs shouldn't hold.
        const type = await errorType(res);
        throw new MailError(`Resend refused the message (${type})`, res.status);
      }
    },
  };
}

/** Mailpit: POST /api/v1/send (schema from the running Mailpit's /api/v1/swagger.json). */
function mailpitMailer(from: string, baseUrl: string, fetchImpl: typeof fetch): Mailer {
  const sender = parseAddress(from);
  return {
    async send(message) {
      const res = await post(fetchImpl, new URL('/api/v1/send', baseUrl).href, {
        body: {
          From: { Email: sender.email, Name: sender.name },
          To: [{ Email: message.to }],
          Subject: message.subject,
          Text: message.text,
          HTML: message.html,
        },
      });
      if (!res.ok) throw new MailError('Mailpit refused the message', res.status);
    },
  };
}

async function post(
  fetchImpl: typeof fetch,
  url: string,
  { headers = {}, body }: { headers?: Record<string, string>; body: unknown },
): Promise<Response> {
  try {
    return await fetchImpl(url, {
      method: 'POST',
      // Resend rejects requests without a User-Agent.
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'stockroom-api', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(MAIL_TIMEOUT_MS),
    });
  } catch (error) {
    throw new MailError('Mail provider unreachable', undefined, { cause: error });
  }
}

async function errorType(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { name?: unknown };
    return typeof body.name === 'string' ? body.name : `HTTP ${String(res.status)}`;
  } catch {
    return `HTTP ${String(res.status)}`;
  }
}

/** "Stockroom <no-reply@x>" → { name: "Stockroom", email: "no-reply@x" }. */
export function parseAddress(value: string): { name: string; email: string } {
  const match = /^\s*(.*?)\s*<([^<>]+)>\s*$/.exec(value);
  return match
    ? { name: match[1] ?? '', email: match[2] ?? '' }
    : { name: '', email: value.trim() };
}

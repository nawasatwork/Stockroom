import type { MailMessage, Mailer } from '../../src/modules/mail/mailer.ts';

export interface MemoryMailer extends Mailer {
  readonly sent: MailMessage[];
  clear(): void;
  /** The messages sent to one address, oldest first. */
  to(email: string): MailMessage[];
}

/** Keeps every message in memory instead of sending it. */
export function createMemoryMailer(): MemoryMailer {
  const sent: MailMessage[] = [];
  return {
    sent,
    send(message) {
      sent.push(message);
      return Promise.resolve();
    },
    clear() {
      sent.length = 0;
    },
    to(email) {
      return sent.filter((m) => m.to === email);
    },
  };
}

/** The token from the link in an email's text ("...#token=<token>"). */
export function tokenFrom(message: MailMessage | undefined): string {
  const token = /#token=([A-Za-z0-9_-]+)/.exec(message?.text ?? '')?.[1];
  if (token === undefined) throw new Error('No token link in the message');
  return token;
}

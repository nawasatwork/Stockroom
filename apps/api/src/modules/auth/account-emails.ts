// The emails an account receives, with their links and the per-recipient cap (ADR 0014).
// Callers run these after the response (runAfterResponse), never inside it.
import { getRequestContext } from '../../lib/request-context.ts';
import type { Mailer } from '../mail/mailer.ts';
import {
  inviteMessage,
  passwordChangedMessage,
  resetPasswordMessage,
  signUpAttemptMessage,
  verifyEmailMessage,
} from '../mail/templates.ts';
import { emailKey } from '../rate-limit/client-key.ts';
import { HOUR } from '../rate-limit/rate-limit.ts';
import type { RateLimitStore } from '../rate-limit/store.ts';
import type { UserDocument } from '../users/user.model.ts';
import { EmailTokenPurpose } from './email-token.model.ts';
import { issueEmailToken } from './email-tokens.service.ts';

/**
 * At most this many account emails per address per hour, across all kinds. Over it,
 * nothing is sent and nothing is said: a 429 would let anyone probe (or trip) the limit
 * for someone else's address. Security notices after a completed action don't count.
 */
export const EMAILS_PER_RECIPIENT_PER_HOUR = 5;

export interface AccountEmails {
  verification(user: UserDocument): Promise<void>;
  passwordReset(user: UserDocument): Promise<void>;
  signUpAttempt(user: UserDocument): Promise<void>;
  passwordChanged(user: UserDocument): Promise<void>;
  /** To an address that may have no account yet. */
  invite(
    to: string,
    details: { orgName: string; inviterName: string; token: string },
  ): Promise<void>;
}

export interface AccountEmailsDependencies {
  mailer: Mailer;
  /** The dashboard's origin: every link points at a dashboard page. */
  appOrigin: string;
  rateLimitStore: RateLimitStore;
}

export function createAccountEmails({
  mailer,
  appOrigin,
  rateLimitStore,
}: AccountEmailsDependencies): AccountEmails {
  // The token goes in the fragment (#), which browsers never send to a server, so it
  // stays out of request logs and Referer headers (ADR 0014).
  const link = (path: string, token?: string) =>
    `${appOrigin}${path}${token === undefined ? '' : `#token=${token}`}`;

  /** Counts one email to the user; false if they're over the hourly cap. */
  async function withinCap(email: string, kind: string): Promise<boolean> {
    const counter = await rateLimitStore.hit(`mail-to:${emailKey(email)}`, HOUR);
    if (counter.count <= EMAILS_PER_RECIPIENT_PER_HOUR) return true;
    getRequestContext()?.log.info({ email: { kind } }, 'Email not sent: recipient limit reached');
    return false;
  }

  async function send(kind: string, mail: Parameters<Mailer['send']>[0]): Promise<void> {
    await mailer.send(mail);
    getRequestContext()?.log.info({ email: { kind } }, 'Email sent');
  }

  return {
    async verification(user) {
      if (!(await withinCap(user.email, 'verify-email'))) return;
      const token = await issueEmailToken(user._id, EmailTokenPurpose.VERIFY_EMAIL);
      await send('verify-email', verifyEmailMessage(user, link('/verify-email', token)));
    },

    async passwordReset(user) {
      if (!(await withinCap(user.email, 'reset-password'))) return;
      const token = await issueEmailToken(user._id, EmailTokenPurpose.RESET_PASSWORD);
      await send('reset-password', resetPasswordMessage(user, link('/reset-password', token)));
    },

    async signUpAttempt(user) {
      if (!(await withinCap(user.email, 'sign-up-attempt'))) return;
      await send('sign-up-attempt', signUpAttemptMessage(user, link('/sign-in')));
    },

    async passwordChanged(user) {
      await send('password-changed', passwordChangedMessage(user, link('/forgot-password')));
    },

    async invite(to, { orgName, inviterName, token }) {
      if (!(await withinCap(to, 'invite'))) return;
      await send(
        'invite',
        inviteMessage(to, { orgName, inviterName }, link('/accept-invite', token)),
      );
    },
  };
}

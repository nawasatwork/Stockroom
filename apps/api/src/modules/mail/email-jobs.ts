// The `email.send` job: every email the API sends (ADR 0014, ADR 0022).
//
// A job says which email and for whom, never its text or its link. Links are made when the
// email is sent, so no token is ever stored unhashed. A second attempt makes a new link,
// and only the newest one works.
import { Types } from 'mongoose';
import { z } from 'zod';
import { getRequestContext } from '../../lib/request-context.ts';
import { EmailTokenPurpose } from '../auth/email-token.model.ts';
import { issueEmailToken } from '../auth/email-tokens.service.ts';
import { PermanentJobError, type JobHandler } from '../jobs/runner.ts';
import { issueInviteToken } from '../orgs/invite-token.service.ts';
import { OrganisationModel } from '../orgs/organisation.model.ts';
import { emailKey } from '../rate-limit/client-key.ts';
import { HOUR } from '../rate-limit/rate-limit.ts';
import type { RateLimitStore } from '../rate-limit/store.ts';
import { UserModel, type UserDocument } from '../users/user.model.ts';
import { MailError, type Mailer, type MailMessage } from './mailer.ts';
import {
  inviteMessage,
  passwordChangedMessage,
  resetPasswordMessage,
  signUpAttemptMessage,
  verifyEmailMessage,
} from './templates.ts';

const emailJobSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.enum(['verify-email', 'reset-password', 'sign-up-attempt', 'password-changed']),
    userId: z.string(),
  }),
  z.object({ kind: z.literal('invite'), orgId: z.string(), inviteId: z.string() }),
]);
export type EmailJob = z.infer<typeof emailJobSchema>;

/**
 * At most this many account emails per address per hour, across all kinds. Over it,
 * nothing is sent and nothing is said: a 429 would let anyone probe (or trip) the limit
 * for someone else's address. Security notices after a completed action don't count.
 */
export const EMAILS_PER_RECIPIENT_PER_HOUR = 5;

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;

/** Six attempts over about two hours: longer than most provider outages. */
export const EMAIL_RETRY_DELAYS_MS = [
  30 * SECOND_MS,
  2 * MINUTE_MS,
  10 * MINUTE_MS,
  30 * MINUTE_MS,
  60 * MINUTE_MS,
] as const;

export interface EmailHandlerDependencies {
  mailer: Mailer;
  /** The dashboard's origin: every link points at a dashboard page. */
  appOrigin: string;
  rateLimitStore: RateLimitStore;
}

export function createEmailHandler({
  mailer,
  appOrigin,
  rateLimitStore,
}: EmailHandlerDependencies): JobHandler {
  // The token goes in the fragment (#), which browsers never send to a server, so it
  // stays out of request logs and Referer headers (ADR 0014).
  const link = (path: string, token?: string) =>
    `${appOrigin}${path}${token === undefined ? '' : `#token=${token}`}`;

  /** The message to send, or null when the reason for it is gone. */
  async function compose(job: EmailJob, withinCap: CapCheck): Promise<MailMessage | null> {
    if (job.kind === 'invite') {
      const orgId = new Types.ObjectId(job.orgId);
      const invite = await issueInviteToken(orgId, job.inviteId);
      if (invite === null || !(await withinCap(invite.email))) return null;
      const [org, inviter] = await Promise.all([
        OrganisationModel.findById(orgId),
        UserModel.findById(invite.invitedBy),
      ]);
      return inviteMessage(
        invite.email,
        { orgName: org?.name ?? '', inviterName: inviter?.name ?? '' },
        link('/accept-invite', invite.token),
      );
    }

    const user = await UserModel.findById(job.userId);
    if (user === null) return null;
    if (job.kind === 'password-changed') {
      return passwordChangedMessage(user, link('/forgot-password'));
    }
    if (job.kind === 'verify-email' && user.emailVerifiedAt !== null) return null;
    if (!(await withinCap(user.email))) return null;
    switch (job.kind) {
      case 'verify-email':
        return verifyEmailMessage(
          user,
          link('/verify-email', await newToken(user, EmailTokenPurpose.VERIFY_EMAIL)),
        );
      case 'reset-password':
        return resetPasswordMessage(
          user,
          link('/reset-password', await newToken(user, EmailTokenPurpose.RESET_PASSWORD)),
        );
      case 'sign-up-attempt':
        return signUpAttemptMessage(user, link('/sign-in'));
    }
  }

  return {
    retryDelaysMs: EMAIL_RETRY_DELAYS_MS,
    async run(payload, { attempt }) {
      const parsed = emailJobSchema.safeParse(payload);
      if (!parsed.success) throw new PermanentJobError('Not an email this version knows');
      const job = parsed.data;
      const log = getRequestContext()?.log;

      const message = await compose(job, async (email) => {
        // Counted once per email, not once per attempt.
        if (attempt > 1) return true;
        const counter = await rateLimitStore.hit(`mail-to:${emailKey(email)}`, HOUR);
        if (counter.count <= EMAILS_PER_RECIPIENT_PER_HOUR) return true;
        log?.info({ email: { kind: job.kind } }, 'Email not sent: recipient limit reached');
        return false;
      });
      if (message === null) return;
      try {
        await mailer.send(message);
      } catch (error) {
        if (error instanceof MailError && isRefusal(error.status)) {
          throw new PermanentJobError(error.message, { cause: error });
        }
        throw error;
      }
      log?.info({ email: { kind: job.kind } }, 'Email sent');
    },
  };
}

type CapCheck = (email: string) => Promise<boolean>;

const newToken = (user: UserDocument, purpose: EmailTokenPurpose) =>
  issueEmailToken(user._id, purpose);

/**
 * The provider read the message and said no: the same message will get the same answer.
 * Not so for 401 (our key is wrong, and may be fixed), 408, 409, 425 and 429 (try later),
 * 5xx, and no answer at all.
 */
function isRefusal(status: number | undefined): boolean {
  const worthRetrying = [401, 408, 409, 425, 429];
  return status !== undefined && status >= 400 && status < 500 && !worthRetrying.includes(status);
}

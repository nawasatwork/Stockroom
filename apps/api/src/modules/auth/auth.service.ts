// Sign-up, sign-in, email verification and password reset. Routes call these; they know
// nothing about HTTP.
import {
  ErrorCode,
  type ForgotPasswordRequest,
  type LoginRequest,
  type RegisterRequest,
  type ResetPasswordRequest,
  type VerifyEmailRequest,
} from '@stockroom/shared';
import { runAfterResponse } from '../../lib/background.ts';
import { isDuplicateKey } from '../../db/errors.ts';
import { DEMO_VISITOR } from '../../demo/demo.ts';
import { AppError, notFoundError } from '../../lib/errors.ts';
import { getRequestContext } from '../../lib/request-context.ts';
import { AuditAction } from '../audit/audit.model.ts';
import { audit } from '../audit/audit.service.ts';
import { emailKey } from '../rate-limit/client-key.ts';
import type { Jobs, JobSpec } from '../jobs/jobs.service.ts';
import type { AccountEmailKind } from '../mail/email-jobs.ts';
import type { LoginGuard } from '../rate-limit/login-guard.ts';
import { tooManyRequests } from '../rate-limit/rate-limit.ts';
import { UserModel, type UserDocument } from '../users/user.model.ts';
import type { AccessTokens } from './access-token.ts';
import { EmailTokenPurpose } from './email-token.model.ts';
import { consumeEmailToken } from './email-tokens.service.ts';
import { hashPassword, needsRehash, verifyAgainstDummy, verifyPassword } from './password.ts';
import { createSession, revokeAllSessions, type ClientInfo } from './sessions.service.ts';

export interface SignedIn {
  user: UserDocument;
  accessToken: string;
  refreshToken: string;
  refreshExpiresAt: Date;
}

/**
 * Creates the account, unless the email is taken, in which case it creates nothing.
 * Either way the caller gets the same answer and the same timing (the password is always
 * hashed, one insert is always attempted, and everything else happens after the
 * response), so sign-up cannot reveal who has an account.
 *
 * The emails are how the truth reaches the right person: a new account gets a
 * verification link; the owner of a taken address hears that someone tried to sign up.
 */
export async function register(
  { email, password, name }: RegisterRequest,
  jobs: Jobs,
): Promise<void> {
  const passwordHash = await hashPassword(password);
  try {
    const user = await UserModel.create({ email, passwordHash, name });
    runAfterResponse('sign-up', async () => {
      await audit({ action: AuditAction.USER_REGISTERED, actorUserId: user._id });
      await jobs.add(accountEmail('verify-email', user));
    });
  } catch (error) {
    // The unique index decides, not a findOne() beforehand: two sign-ups racing for the
    // same email can't both pass a check, but only one can pass the index.
    if (!isDuplicateKey(error)) throw error;
    runAfterResponse('sign-up-existing-email', async () => {
      getRequestContext()?.log.info('Sign-up for an existing email: notifying the owner');
      const existing = await UserModel.findOne({ email });
      if (existing !== null) await jobs.add(accountEmail('sign-up-attempt', existing));
    });
  }
}

/** Marks the email verified. The token proves the user received our email. */
export async function verifyEmail({ token }: VerifyEmailRequest): Promise<void> {
  const userId = await consumeEmailToken(token, EmailTokenPurpose.VERIFY_EMAIL);
  if (userId === null) throw tokenInvalid();
  const result = await UserModel.updateOne(
    { _id: userId, emailVerifiedAt: null },
    { $set: { emailVerifiedAt: new Date() } },
  );
  if (result.modifiedCount === 1) {
    await audit({ action: AuditAction.EMAIL_VERIFIED, actorUserId: userId });
  }
}

/** A new verification link for a signed-in user who hasn't verified yet. */
export function resendVerification(userId: string, jobs: Jobs): void {
  runAfterResponse('resend-verification', async () => {
    const user = await UserModel.findById(userId);
    // Gone (null) or already verified: nothing to send.
    if (user?.emailVerifiedAt !== null) return;
    await jobs.add(accountEmail('verify-email', user));
  });
}

/**
 * Sends a reset link if the account exists. Everything happens after the response, so
 * the answer and its timing are the same for any email (ADR 0014).
 */
export function requestPasswordReset({ email }: ForgotPasswordRequest, jobs: Jobs): void {
  runAfterResponse('password-reset-request', async () => {
    const user = await UserModel.findOne({ email });
    if (user === null) {
      getRequestContext()?.log.info('Password reset requested for an unknown email');
      return;
    }
    await audit({ action: AuditAction.PASSWORD_RESET_REQUESTED, actorUserId: user._id });
    await jobs.add(accountEmail('reset-password', user));
  });
}

/**
 * Sets a new password from a reset link and signs the user out everywhere: whoever had
 * the old password, or a stolen session, is locked out (ADR 0014).
 */
export async function resetPassword(
  { token, password }: ResetPasswordRequest,
  jobs: Jobs,
): Promise<void> {
  const userId = await consumeEmailToken(token, EmailTokenPurpose.RESET_PASSWORD);
  if (userId === null) throw tokenInvalid();
  const user = await UserModel.findById(userId);
  if (user === null) throw tokenInvalid();

  user.passwordHash = await hashPassword(password);
  // Reading the reset email proves control of the address, as a verification link would.
  user.emailVerifiedAt ??= new Date();
  await user.save();

  const sessionsRevoked = await revokeAllSessions(user._id, 'password-reset');
  await audit({
    action: AuditAction.PASSWORD_RESET,
    actorUserId: user._id,
    meta: { sessionsRevoked },
  });
  runAfterResponse('password-changed-notice', () =>
    jobs.add(accountEmail('password-changed', user)),
  );
}

/**
 * Checks the password and opens a new session (a new device sign-in, ADR 0009), with
 * brute-force protection around it (ADR 0013).
 */
export async function login(
  { email, password }: LoginRequest,
  client: ClientInfo,
  accessTokens: AccessTokens,
  guard: LoginGuard,
): Promise<SignedIn> {
  // A locked-out email is refused before the password is even looked at, so guessing
  // during a lockout teaches the attacker nothing.
  const check = await guard.check(email, client.ip);
  if (!check.allowed) throw tooManyRequests(check.resetInMs);

  const user = await UserModel.findOne({ email });
  const passwordOk =
    user === null
      ? await verifyAgainstDummy(password).then(() => false)
      : await verifyPassword(password, user.passwordHash);

  if (user === null || !passwordOk) {
    const lockedOut = await guard.recordFailure(email, client.ip);
    // The email itself is not stored in the audit log, only a hash of it, so the log
    // doesn't collect addresses that people mistyped or attackers tried.
    const details = { actorUserId: user?._id, meta: { emailHash: emailKey(email) } };
    await audit({ action: AuditAction.LOGIN_FAILED, ...details });
    if (lockedOut) await audit({ action: AuditAction.LOGIN_LOCKED_OUT, ...details });
    throw invalidCredentials();
  }
  await guard.recordSuccess(email, client.ip);

  // The password is in hand right now, the only moment an old hash can be upgraded.
  if (needsRehash(user.passwordHash)) {
    user.passwordHash = await hashPassword(password);
    await user.save();
  }

  const { session, refreshToken } = await createSession(user._id, client);
  const accessToken = await accessTokens.sign({
    userId: user._id.toString(),
    sessionId: session._id.toString(),
  });
  await audit({
    action: AuditAction.LOGIN_SUCCEEDED,
    actorUserId: user._id,
    targetType: 'session',
    targetId: session._id.toString(),
  });
  return { user, accessToken, refreshToken, refreshExpiresAt: session.expiresAt };
}

/**
 * "Look around the demo" (ADR 0030): a new read-only session for the shared visitor
 * account, with no password. Not written to the audit log: it would only collect visitors.
 */
export async function startDemoSession(
  client: ClientInfo,
  accessTokens: AccessTokens,
): Promise<SignedIn> {
  const user = await UserModel.findOne({ email: DEMO_VISITOR.email });
  if (user === null) throw notFoundError("The demo isn't set up on this server.");
  const { session, refreshToken } = await createSession(user._id, client, { demo: true });
  const accessToken = await accessTokens.sign({
    userId: user._id.toString(),
    sessionId: session._id.toString(),
    demo: true,
  });
  return { user, accessToken, refreshToken, refreshExpiresAt: session.expiresAt };
}

export async function findUser(userId: string): Promise<UserDocument | null> {
  return UserModel.findById(userId);
}

/** One answer for unknown, expired, used and mistyped links. */
export function tokenInvalid(): AppError {
  return new AppError(400, ErrorCode.TOKEN_INVALID, 'Invalid or expired link', {
    detail: 'This link is invalid, expired or already used. Ask for a new one.',
  });
}

/** For actions that need a proven email address (ADR 0014). `when`: "before ...". */
export function emailNotVerified(when: string): AppError {
  return new AppError(403, ErrorCode.EMAIL_NOT_VERIFIED, 'Email not verified', {
    detail: `Verify your email address ${when}.`,
  });
}

/** One answer for "no such email" and "wrong password" (no user enumeration). */
function invalidCredentials(): AppError {
  return new AppError(401, ErrorCode.INVALID_CREDENTIALS, 'Invalid email or password');
}

/** The job that sends an email to a user (ADR 0022). */
function accountEmail(kind: AccountEmailKind, user: UserDocument): JobSpec {
  return { type: 'email.send', payload: { kind, userId: user._id.toString() } };
}

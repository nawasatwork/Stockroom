// Sign-up, sign-in and sign-out. Routes call these; they know nothing about HTTP.
import { ErrorCode, type LoginRequest, type RegisterRequest } from '@stockroom/shared';
import { mongo } from 'mongoose';
import { AppError } from '../../lib/errors.ts';
import { getRequestContext } from '../../lib/request-context.ts';
import { AuditAction } from '../audit/audit.model.ts';
import { audit } from '../audit/audit.service.ts';
import { emailKey } from '../rate-limit/client-key.ts';
import type { LoginGuard } from '../rate-limit/login-guard.ts';
import { tooManyRequests } from '../rate-limit/rate-limit.ts';
import { UserModel, type UserDocument } from '../users/user.model.ts';
import type { AccessTokens } from './access-token.ts';
import { hashPassword, needsRehash, verifyAgainstDummy, verifyPassword } from './password.ts';
import { createSession, type ClientInfo } from './sessions.service.ts';

export interface SignedIn {
  user: UserDocument;
  accessToken: string;
  refreshToken: string;
  refreshExpiresAt: Date;
}

/**
 * Creates the account, unless the email is taken, in which case it does nothing. Either
 * way the caller gets the same answer and the same timing (the password is always
 * hashed), so sign-up cannot reveal who has an account.
 *
 * Next: the verification email (PR 6) will tell the real owner of a taken address that
 * someone tried to sign up with it, which is how they learn about it instead.
 */
export async function register({ email, password, name }: RegisterRequest): Promise<void> {
  const passwordHash = await hashPassword(password);
  try {
    const user = await UserModel.create({ email, passwordHash, name });
    await audit({ action: AuditAction.USER_REGISTERED, actorUserId: user._id });
  } catch (error) {
    // The unique index decides, not a findOne() beforehand: two sign-ups racing for the
    // same email can't both pass a check, but only one can pass the index.
    if (isDuplicateKeyError(error)) {
      getRequestContext()?.log.info('Sign-up for an existing email ignored');
      return;
    }
    throw error;
  }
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

export async function findUser(userId: string): Promise<UserDocument | null> {
  return UserModel.findById(userId);
}

/** One answer for "no such email" and "wrong password" (no user enumeration). */
function invalidCredentials(): AppError {
  return new AppError(401, ErrorCode.INVALID_CREDENTIALS, 'Invalid email or password');
}

function isDuplicateKeyError(error: unknown): boolean {
  return error instanceof mongo.MongoServerError && error.code === 11000;
}

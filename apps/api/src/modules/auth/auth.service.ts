// Sign-up, sign-in and sign-out. Routes call these; they know nothing about HTTP.
import { ErrorCode, type LoginRequest, type RegisterRequest } from '@stockroom/shared';
import { mongo } from 'mongoose';
import { AppError } from '../../lib/errors.ts';
import { getRequestContext } from '../../lib/request-context.ts';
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
    await UserModel.create({ email, passwordHash, name });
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

/** Checks the password and opens a new session (a new device sign-in, ADR 0009). */
export async function login(
  { email, password }: LoginRequest,
  client: ClientInfo,
  accessTokens: AccessTokens,
): Promise<SignedIn> {
  const user = await UserModel.findOne({ email });
  if (user === null) {
    await verifyAgainstDummy(password);
    throw invalidCredentials();
  }
  if (!(await verifyPassword(password, user.passwordHash))) throw invalidCredentials();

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

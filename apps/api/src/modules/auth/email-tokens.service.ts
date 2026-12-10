// Issuing and consuming the tokens in emailed links (ADR 0014).
import type { Types } from 'mongoose';
import { generateToken, hashToken } from '../../lib/secure-token.ts';
import {
  EMAIL_TOKEN_TTL_MS,
  EmailTokenModel,
  type EmailTokenPurpose,
} from './email-token.model.ts';

/**
 * A new token for the user, returned once and stored only as a hash. The user's older
 * unused tokens for the same purpose are deleted, so only the latest link works.
 */
export async function issueEmailToken(
  userId: Types.ObjectId,
  purpose: EmailTokenPurpose,
): Promise<string> {
  const token = generateToken();
  await EmailTokenModel.deleteMany({ userId, purpose, usedAt: null });
  await EmailTokenModel.create({
    userId,
    purpose,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + EMAIL_TOKEN_TTL_MS[purpose]),
  });
  return token;
}

/**
 * Uses up a token: returns its user, or null if it is unknown, expired, already used or
 * for another purpose (one answer for all, so the caller can't tell them apart).
 *
 * One atomic update that only matches an unused token, so two clicks on the same link,
 * racing, cannot both succeed.
 */
export async function consumeEmailToken(
  token: string,
  purpose: EmailTokenPurpose,
): Promise<Types.ObjectId | null> {
  const now = new Date();
  const used = await EmailTokenModel.findOneAndUpdate(
    { tokenHash: hashToken(token), purpose, usedAt: null, expiresAt: { $gt: now } },
    { $set: { usedAt: now } },
  );
  return used?.userId ?? null;
}

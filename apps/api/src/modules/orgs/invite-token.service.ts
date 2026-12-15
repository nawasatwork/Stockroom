// The token in an invite's link. Made when the email is sent, not when the invite is
// created (ADR 0022), so it never has to be stored anywhere but as a hash.
import { Types } from 'mongoose';
import { generateToken, hashToken } from '../../lib/secure-token.ts';
import { InviteModel } from './invite.model.ts';

/**
 * A new token for a pending invite, replacing any earlier one: only the newest link works.
 * Null if the invite was revoked, accepted, replaced or has expired. Runs in the org's
 * tenant context.
 */
export async function issueInviteToken(
  orgId: Types.ObjectId,
  inviteId: string,
): Promise<{ email: string; invitedBy: Types.ObjectId; token: string } | null> {
  const token = generateToken();
  const invite = await InviteModel.findOneAndUpdate(
    {
      orgId,
      _id: new Types.ObjectId(inviteId),
      acceptedAt: null,
      expiresAt: { $gt: new Date() },
    },
    { $set: { tokenHash: hashToken(token) } },
  );
  return invite === null ? null : { email: invite.email, invitedBy: invite.invitedBy, token };
}

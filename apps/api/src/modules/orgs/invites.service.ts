// Inviting people into an organisation, and accepting (M1 design note, "Invites").
import {
  ErrorCode,
  type CreateInviteRequest,
  type Invite,
  type Membership,
} from '@stockroom/shared';
import { Types } from 'mongoose';
import { AppError, notFoundError } from '../../lib/errors.ts';
import { generateToken, hashToken } from '../../lib/secure-token.ts';
import { unscoped, withTenant } from '../../lib/tenant-context.ts';
import { AuditAction } from '../audit/audit.model.ts';
import { audit } from '../audit/audit.service.ts';
import { emailNotVerified, tokenInvalid } from '../auth/auth.service.ts';
import { unauthenticated } from '../auth/authenticate.ts';
import type { Jobs } from '../jobs/jobs.service.ts';
import { UserModel } from '../users/user.model.ts';
import { INVITE_TTL_MS, InviteModel, type InviteDocument } from './invite.model.ts';
import { MembershipModel } from './membership.model.ts';
import type { OrgAccess } from './org-access.ts';
import { OrganisationModel, toOrgDto } from './organisation.model.ts';
import { forbidden, inTransaction, lockOrg } from './orgs.service.ts';

/**
 * Creates an invite, and in the same transaction the job that emails its link (ADR 0022).
 * Inviting the same address again replaces the earlier invite, so only the newest works.
 *
 * Runs inside the org's tenant context (set by the org middleware): every invite query
 * below is checked against it by the tenantScoped plugin.
 */
export async function createInvite(
  access: OrgAccess,
  { email, role }: CreateInviteRequest,
  jobs: Jobs,
): Promise<Invite> {
  const { orgId, userId } = access;
  if (access.role === 'admin' && role !== 'staff') {
    throw forbidden('Admins can only invite staff. Ask an owner to invite an admin.');
  }

  const existingUser = await UserModel.findOne({ email });
  if (
    existingUser !== null &&
    (await MembershipModel.exists({ orgId, userId: existingUser._id }))
  ) {
    throw alreadyMember('This person is already a member.');
  }

  const { invite, job } = await inTransaction(async (session) => {
    await InviteModel.deleteMany({ orgId, email }, { session });
    const [created] = await InviteModel.create(
      [
        {
          orgId,
          email,
          role,
          // Matches no link: the real token is made when the email is sent, and replaces this.
          tokenHash: hashToken(generateToken()),
          invitedBy: new Types.ObjectId(userId),
          expiresAt: new Date(Date.now() + INVITE_TTL_MS),
        },
      ],
      { session },
    );
    if (created === undefined) throw new Error('Invite was not created');
    const inviteId = created._id.toString();
    return {
      invite: created,
      job: await jobs.create(
        {
          type: 'email.send',
          orgId,
          payload: { kind: 'invite', orgId: orgId.toString(), inviteId },
        },
        session,
      ),
    };
  });
  jobs.ring(job);

  await audit({
    action: AuditAction.MEMBER_INVITED,
    orgId,
    actorUserId: userId,
    targetType: 'invite',
    targetId: invite._id.toString(),
    meta: { email, role },
  });

  const inviter = await UserModel.findById(userId);
  return toInviteDto(invite, inviter === null ? null : { id: userId, name: inviter.name });
}

/** Invites that can still be accepted, newest first. */
export async function listPendingInvites(orgId: Types.ObjectId): Promise<Invite[]> {
  const invites = await InviteModel.find({
    orgId,
    acceptedAt: null,
    expiresAt: { $gt: new Date() },
  }).sort({ createdAt: -1 });
  const inviters = await UserModel.find({ _id: { $in: invites.map((i) => i.invitedBy) } });
  const byId = new Map(inviters.map((u) => [u._id.toString(), u]));
  return invites.map((invite) => {
    const inviter = byId.get(invite.invitedBy.toString());
    return toInviteDto(invite, inviter ? { id: inviter._id.toString(), name: inviter.name } : null);
  });
}

/** Withdraws a pending invite: its link stops working. Admins may only revoke staff invites. */
export async function revokeInvite(access: OrgAccess, inviteId: string): Promise<void> {
  const { orgId, userId } = access;
  if (!Types.ObjectId.isValid(inviteId)) throw notFoundError('No such invite.');
  const invite = await InviteModel.findOne({
    orgId,
    _id: new Types.ObjectId(inviteId),
    acceptedAt: null,
  });
  if (invite === null) throw notFoundError('No such invite.');
  if (access.role === 'admin' && invite.role !== 'staff') {
    throw forbidden('Admins can only revoke staff invites.');
  }
  await InviteModel.deleteOne({ orgId, _id: invite._id });
  await audit({
    action: AuditAction.INVITE_REVOKED,
    orgId,
    actorUserId: userId,
    targetType: 'invite',
    targetId: inviteId,
    meta: { email: invite.email, role: invite.role },
  });
}

/**
 * Joins the org the invite is for. The signed-in user's verified email must be the
 * invited address.
 */
export async function acceptInvite(userId: string, token: string): Promise<Membership> {
  const user = await UserModel.findById(userId);
  if (user === null) throw unauthenticated('Account no longer exists.');

  // The token is all we have, so this one lookup can't be scoped to an org yet: the
  // deliberate, logged exception that ADR 0012 provides for. Everything after it is scoped.
  const now = new Date();
  const invite = await unscoped('accept invite: find by token', () =>
    InviteModel.findOne({ tokenHash: hashToken(token), acceptedAt: null, expiresAt: { $gt: now } }),
  );
  if (invite === null) throw tokenInvalid();
  // Don't say which address it was for: the link may have reached the wrong person.
  if (invite.email !== user.email) {
    throw forbidden('This invite was sent to a different email address. Sign in with that one.');
  }
  if (user.emailVerifiedAt === null) throw emailNotVerified('before accepting an invite');

  const { orgId, role } = invite;
  await withTenant(orgId, () =>
    inTransaction(async (session) => {
      await lockOrg(orgId, session);
      if (await MembershipModel.exists({ orgId, userId: user._id }).session(session)) {
        throw alreadyMember('You are already a member of this organisation.');
      }
      // Only an unused invite can be taken: two accepts racing can't both join.
      const taken = await InviteModel.findOneAndUpdate(
        { orgId, _id: invite._id, acceptedAt: null },
        { $set: { acceptedAt: now } },
        { session },
      );
      if (taken === null) throw tokenInvalid();
      await MembershipModel.create([{ orgId, userId: user._id, role }], { session });
    }),
  );

  await audit({
    action: AuditAction.MEMBER_JOINED,
    orgId,
    actorUserId: user._id,
    targetType: 'invite',
    targetId: invite._id.toString(),
    meta: { role },
  });
  const org = await OrganisationModel.findById(orgId);
  if (org === null) throw notFoundError('No such organisation.');
  return { org: toOrgDto(org), role };
}

function alreadyMember(detail: string): AppError {
  return new AppError(409, ErrorCode.ALREADY_MEMBER, 'Already a member', { detail });
}

function toInviteDto(
  invite: InviteDocument,
  invitedBy: { id: string; name: string } | null,
): Invite {
  return {
    id: invite._id.toString(),
    email: invite.email,
    role: invite.role,
    invitedBy,
    createdAt: invite.createdAt.toISOString(),
    expiresAt: invite.expiresAt.toISOString(),
  };
}

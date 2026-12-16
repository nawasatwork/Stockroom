// Organisations and memberships: create, list, change roles, remove members, read the
// audit log. The rules are in the M1 design note ("Roles" and its PR 7 clarifications).
import {
  ErrorCode,
  type AuditEvent,
  type AuditLogQuery,
  type Currency,
  type Member,
  type Membership,
  type Role,
} from '@stockroom/shared';
import mongoose, { mongo, Types, type ClientSession } from 'mongoose';
import { randomBytes } from 'node:crypto';
import { AppError, notFoundError } from '../../lib/errors.ts';
import { AuditAction, AuditEventModel } from '../audit/audit.model.ts';
import { actorNames } from '../audit/actor.ts';
import { audit } from '../audit/audit.service.ts';
import { emailNotVerified } from '../auth/auth.service.ts';
import { ProductModel } from '../catalogue/product.model.ts';
import { ImportModel } from '../imports/import.model.ts';
import { UserModel } from '../users/user.model.ts';
import { MembershipModel, type MembershipDocument } from './membership.model.ts';
import { OrganisationModel, toOrgDto } from './organisation.model.ts';

/**
 * Creates the organisation with the caller as its owner, both in one transaction: there
 * is never an org without an owner, even for a moment. Needs a verified email.
 */
export async function createOrganisation(
  userId: string,
  name: string,
  currency: Currency = 'USD',
): Promise<Membership> {
  const user = await UserModel.findById(userId);
  if (user === null) throw notFoundError('No such user.');
  if (user.emailVerifiedAt === null) throw emailNotVerified('before creating an organisation');

  // The first try uses the plain slug; if it's taken, retry with a random suffix. The
  // unique index decides (not a lookup first), so two shops named alike can't race.
  for (let attempt = 0; ; attempt += 1) {
    const slug = attempt === 0 ? slugify(name) : `${slugify(name)}-${randomSuffix()}`;
    try {
      const org = await inTransaction(async (session) => {
        const [created] = await OrganisationModel.create(
          [{ name, slug, currency, createdBy: user._id }],
          {
            session,
          },
        );
        if (created === undefined) throw new Error('Organisation was not created');
        await MembershipModel.create([{ orgId: created._id, userId: user._id, role: 'owner' }], {
          session,
        });
        return created;
      });
      await audit({
        action: AuditAction.ORG_CREATED,
        orgId: org._id,
        actorUserId: user._id,
        targetType: 'org',
        targetId: org._id.toString(),
        meta: { name, currency },
      });
      return { org: toOrgDto(org), role: 'owner' };
    } catch (error) {
      if (attempt < 3 && isDuplicateSlug(error)) continue;
      throw error;
    }
  }
}

/** Every organisation the user belongs to, oldest membership first. */
export async function listMembershipsForUser(userId: string): Promise<Membership[]> {
  const memberships = await MembershipModel.find({ userId: new Types.ObjectId(userId) }).sort({
    createdAt: 1,
  });
  const orgs = await OrganisationModel.find({ _id: { $in: memberships.map((m) => m.orgId) } });
  const byId = new Map(orgs.map((org) => [org._id.toString(), org]));
  return memberships.flatMap((m) => {
    const org = byId.get(m.orgId.toString());
    return org === undefined ? [] : [{ org: toOrgDto(org), role: m.role }];
  });
}

/** The caller's membership in an org, or null: the org middleware turns null into 404. */
export async function findMembership(
  orgId: string,
  userId: string,
): Promise<MembershipDocument | null> {
  if (!Types.ObjectId.isValid(orgId)) return null;
  return MembershipModel.findOne({
    orgId: new Types.ObjectId(orgId),
    userId: new Types.ObjectId(userId),
  });
}

export async function getOrganisation(orgId: Types.ObjectId) {
  const org = await OrganisationModel.findById(orgId);
  if (org === null) throw notFoundError('No such organisation.');
  return org;
}

/**
 * Changes the shop's settings (owner only, checked by the route). Only fields that really
 * change are written and audited, as `{ field: { from, to } }`.
 *
 * The currency can change only while the shop has no products: their prices are in the
 * old currency (CURRENCY_LOCKED, ADR 0015). Nor while an import is creating some.
 */
export async function updateOrganisation(
  orgId: Types.ObjectId,
  actorUserId: string,
  changes: {
    name?: string | undefined;
    currency?: Currency | undefined;
    shopOpen?: boolean | undefined;
  },
) {
  const org = await getOrganisation(orgId);
  if (
    changes.currency !== undefined &&
    changes.currency !== org.currency &&
    ((await ProductModel.exists({ orgId })) !== null ||
      (await ImportModel.exists({ orgId, status: 'applying' })) !== null)
  ) {
    throw new AppError(409, ErrorCode.CURRENCY_LOCKED, 'Currency is locked', {
      detail: 'The shop has products, and their prices are in the current currency.',
    });
  }
  const changed: Record<string, { from: unknown; to: unknown }> = {};
  for (const field of ['name', 'currency', 'shopOpen'] as const) {
    const to = changes[field];
    if (to !== undefined && to !== org[field]) {
      changed[field] = { from: org[field], to };
      org.set(field, to);
    }
  }
  if (Object.keys(changed).length === 0) return org;

  await org.save();
  await audit({
    action: AuditAction.ORG_UPDATED,
    orgId,
    actorUserId,
    targetType: 'org',
    targetId: orgId.toString(),
    meta: { changes: changed },
  });
  return org;
}

export async function listMembers(orgId: Types.ObjectId): Promise<Member[]> {
  const memberships = await MembershipModel.find({ orgId }).sort({ createdAt: 1 });
  const users = await UserModel.find({ _id: { $in: memberships.map((m) => m.userId) } });
  const byId = new Map(users.map((u) => [u._id.toString(), u]));
  return memberships.flatMap((m) => {
    const user = byId.get(m.userId.toString());
    if (user === undefined) return [];
    return [
      {
        userId: user._id.toString(),
        name: user.name,
        email: user.email,
        role: m.role,
        joinedAt: m.createdAt.toISOString(),
      },
    ];
  });
}

/**
 * Gives a member a new role. Owners only. The last owner cannot be demoted (409).
 *
 * Everything is re-read inside the transaction, including the actor's own role: between
 * the middleware's check and now, the actor may have been demoted by someone else.
 */
export async function changeRole(
  orgId: Types.ObjectId,
  actorUserId: string,
  targetUserId: string,
  role: Role,
): Promise<Member> {
  const result = await inTransaction(async (session) => {
    const { actor, target } = await lockAndLoad(orgId, actorUserId, targetUserId, session);
    if (actor.role !== 'owner') throw forbidden('Only owners can change roles.');
    const from = target.role;
    if (from === role) return { target, from };
    if (from === 'owner') await ensureAnotherOwner(orgId, session);
    target.role = role;
    await target.save({ session });
    return { target, from };
  });

  if (result.from !== role) {
    await audit({
      action: AuditAction.MEMBER_ROLE_CHANGED,
      orgId,
      actorUserId,
      targetType: 'user',
      targetId: targetUserId,
      meta: { from: result.from, to: role },
    });
  }
  const member = (await listMembers(orgId)).find((m) => m.userId === targetUserId);
  if (member === undefined) throw notFoundError('No such member.');
  return member;
}

/**
 * Removes a member, or lets one leave. Owners may remove anyone, admins only staff,
 * anyone may remove themselves. The last owner can do neither (409).
 */
export async function removeMember(
  orgId: Types.ObjectId,
  actorUserId: string,
  targetUserId: string,
): Promise<void> {
  const leaving = actorUserId === targetUserId;
  const removed = await inTransaction(async (session) => {
    const { actor, target } = await lockAndLoad(orgId, actorUserId, targetUserId, session);
    const allowed =
      leaving || actor.role === 'owner' || (actor.role === 'admin' && target.role === 'staff');
    if (!allowed) {
      throw forbidden(
        actor.role === 'admin'
          ? 'Admins can only remove staff.'
          : 'Only owners and admins can remove members.',
      );
    }
    if (target.role === 'owner') await ensureAnotherOwner(orgId, session);
    await MembershipModel.deleteOne({ _id: target._id }, { session });
    return target;
  });

  await audit({
    action: leaving ? AuditAction.MEMBER_LEFT : AuditAction.MEMBER_REMOVED,
    orgId,
    actorUserId,
    targetType: 'user',
    targetId: targetUserId,
    meta: { role: removed.role },
  });
}

/** The org's audit events, newest first, a page at a time. */
export async function orgAuditLog(
  orgId: Types.ObjectId,
  { before, limit }: AuditLogQuery,
): Promise<{ events: AuditEvent[]; nextCursor: string | null }> {
  const filter =
    before === undefined ? { orgId } : { orgId, _id: { $lt: new Types.ObjectId(before) } };
  // One extra tells us whether there is a next page, without a count query.
  const rows = await AuditEventModel.find(filter)
    .sort({ _id: -1 })
    .limit(limit + 1)
    .lean();
  const page = rows.slice(0, limit);

  const nameOf = await actorNames(orgId, page);

  return {
    events: page.map((e) => {
      return {
        id: e._id.toString(),
        action: e.action,
        actor: nameOf(e),
        targetType: e.targetType ?? null,
        targetId: e.targetId ?? null,
        meta: (e.meta ?? {}) as Record<string, unknown>,
        ip: e.ip,
        at: e.at.toISOString(),
      };
    }),
    nextCursor: rows.length > limit ? (page.at(-1)?._id.toString() ?? null) : null,
  };
}

export function forbidden(detail: string): AppError {
  return new AppError(403, ErrorCode.FORBIDDEN, 'Not allowed', { detail });
}

/**
 * Runs `fn` in a transaction. Mongoose retries it on a transient error, such as a write
 * conflict with a concurrent membership change.
 */
export function inTransaction<T>(fn: (session: ClientSession) => Promise<T>): Promise<T> {
  return mongoose.connection.transaction(fn);
}

/** For a caller that must write something of its own in the same transaction, or not at all. */
export interface OwnWrites<T> {
  /** The very first write. Throwing stops everything before any stock is touched. */
  before(session: ClientSession): Promise<void>;
  /** The last one, with the result. */
  after(session: ClientSession, result: T): Promise<void>;
}

/**
 * Bumps the org's membership version inside the transaction (see lockAndLoad for why).
 * Every transaction that changes an org's memberships calls this first.
 */
export async function lockOrg(orgId: Types.ObjectId, session: ClientSession): Promise<void> {
  const locked = await OrganisationModel.updateOne(
    { _id: orgId },
    { $inc: { membershipVersion: 1 } },
    { session },
  );
  if (locked.matchedCount === 0) throw notFoundError('No such organisation.');
}

/**
 * First write of every membership-changing transaction: bump the org's version. Two
 * concurrent changes in one org now write the same document, so MongoDB lets only one
 * commit and the other is retried, seeing the first's result. Without this, two owners
 * demoting each other would each see the other still owner, and both commit (write skew).
 */
async function lockAndLoad(
  orgId: Types.ObjectId,
  actorUserId: string,
  targetUserId: string,
  session: ClientSession,
): Promise<{ actor: MembershipDocument; target: MembershipDocument }> {
  await lockOrg(orgId, session);

  const [actor, target] = await Promise.all([
    MembershipModel.findOne({ orgId, userId: new Types.ObjectId(actorUserId) }).session(session),
    Types.ObjectId.isValid(targetUserId)
      ? MembershipModel.findOne({ orgId, userId: new Types.ObjectId(targetUserId) }).session(
          session,
        )
      : null,
  ]);
  // The actor was removed a moment ago: to them the org no longer exists.
  if (actor === null) throw notFoundError('No such organisation.');
  if (target === null) throw notFoundError('No such member.');
  return { actor, target };
}

/** Throws LAST_OWNER unless the org has at least one other owner. */
async function ensureAnotherOwner(orgId: Types.ObjectId, session: ClientSession): Promise<void> {
  const owners = await MembershipModel.countDocuments({ orgId, role: 'owner' }).session(session);
  if (owners <= 1) {
    throw new AppError(409, ErrorCode.LAST_OWNER, 'Last owner', {
      detail: 'An organisation needs at least one owner. Make someone else owner first.',
    });
  }
}

/** "Acme Supplies!" → "acme-supplies". Letters and digits only, at most 40 characters. */
export function slugify(name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return slug === '' ? 'org' : slug;
}

function randomSuffix(): string {
  return randomBytes(4).toString('hex').slice(0, 6);
}

function isDuplicateSlug(error: unknown): boolean {
  return (
    error instanceof mongo.MongoServerError &&
    error.code === 11000 &&
    JSON.stringify(error.keyPattern ?? {}).includes('slug')
  );
}

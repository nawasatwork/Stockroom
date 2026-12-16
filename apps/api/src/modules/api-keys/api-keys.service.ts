// Making, listing, revoking and recognising API keys (ADR 0027).
import {
  ErrorCode,
  MAX_API_KEYS,
  type ApiKey,
  type ApiKeyWithSecret,
  type ApiScope,
  type createApiKeyRequestSchema,
} from '@stockroom/shared';
import { Types } from 'mongoose';
import type { z } from 'zod';
import { AppError, notFoundError } from '../../lib/errors.ts';
import { hashToken } from '../../lib/secure-token.ts';
import { unscoped, withTenant } from '../../lib/tenant-context.ts';
import { AuditAction } from '../audit/audit.model.ts';
import { audit } from '../audit/audit.service.ts';
import { inTransaction, lockOrg } from '../orgs/orgs.service.ts';
import { UserModel } from '../users/user.model.ts';
import { ApiKeyModel, type ApiKeyDocument } from './api-key.model.ts';
import { API_KEY_PREFIX_LENGTH, generateApiKey } from './api-key.ts';

/** The member making the change. */
export interface ApiKeyActor {
  orgId: Types.ObjectId;
  userId: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** `lastUsedAt` is at most this much behind. */
export const LAST_USED_STEP_MS = 60 * 60 * 1000;

/** The shop's keys, oldest first. Revoked ones are gone for good and not listed. */
export async function listApiKeys(orgId: Types.ObjectId): Promise<ApiKey[]> {
  const keys = await ApiKeyModel.find({ orgId, revokedAt: null }).sort({ _id: 1 });
  const users = await UserModel.find({ _id: { $in: keys.map((key) => key.createdBy) } });
  const names = new Map(users.map((user) => [user._id.toString(), user.name]));
  return keys.map((key) => toApiKeyDto(key, names.get(key.createdBy.toString()) ?? null));
}

/** Creates a key. The key itself is in this answer and never again. */
export async function createApiKey(
  { orgId, userId }: ApiKeyActor,
  { name, scopes, expiresInDays }: z.output<typeof createApiKeyRequestSchema>,
): Promise<ApiKeyWithSecret> {
  const secret = generateApiKey();
  const now = new Date();
  const key = await inTransaction(async (session) => {
    // One at a time per shop, so two requests can't both be the tenth.
    await lockOrg(orgId, session);
    const count = await ApiKeyModel.countDocuments({ orgId, revokedAt: null }).session(session);
    if (count >= MAX_API_KEYS) {
      throw new AppError(409, ErrorCode.API_KEY_LIMIT, 'Too many API keys', {
        detail: `A shop can have ${String(MAX_API_KEYS)} keys. Revoke one first.`,
      });
    }
    const [created] = await ApiKeyModel.create(
      [
        {
          orgId,
          name,
          scopes,
          prefix: secret.slice(0, API_KEY_PREFIX_LENGTH),
          hash: hashToken(secret),
          createdBy: new Types.ObjectId(userId),
          createdAt: now,
          expiresAt:
            expiresInDays === null ? null : new Date(now.getTime() + expiresInDays * DAY_MS),
        },
      ],
      { session },
    );
    if (created === undefined) throw new Error('API key was not created');
    return created;
  });
  await record(AuditAction.API_KEY_CREATED, userId, key, { scopes, expiresInDays });
  const creator = await UserModel.findById(userId);
  return { apiKey: toApiKeyDto(key, creator?.name ?? null), secret };
}

/** Takes effect with the next request: every request looks the key up. */
export async function revokeApiKey({ orgId, userId }: ApiKeyActor, id: string): Promise<void> {
  const key = Types.ObjectId.isValid(id)
    ? await ApiKeyModel.findOneAndUpdate(
        { orgId, _id: new Types.ObjectId(id), revokedAt: null },
        { $set: { revokedAt: new Date() } },
      )
    : null;
  if (key === null) throw notFoundError('No such API key.');
  await record(AuditAction.API_KEY_REVOKED, userId, key, {});
}

/** The shop a request is for, and what it may do there. */
export interface ApiCaller {
  orgId: Types.ObjectId;
  keyId: Types.ObjectId;
  scopes: readonly ApiScope[];
  lastUsedAt: Date | null;
}

/**
 * Who is calling? `unusable` is a key that was ours once: revoked or expired.
 *
 * The one read of keys outside a shop's context, because the key is what tells us the shop.
 * Searching by the hash also means that no comparison of secrets can leak its timing.
 */
export async function findApiCaller(
  secret: string,
  now = new Date(),
): Promise<ApiCaller | 'unknown' | 'unusable'> {
  const key = await unscoped(
    'find the shop of an API key',
    () => ApiKeyModel.findOne({ hash: hashToken(secret) }),
    { routine: true },
  );
  if (key === null) return 'unknown';
  if (key.revokedAt != null || (key.expiresAt != null && key.expiresAt <= now)) return 'unusable';
  return {
    orgId: key.orgId,
    keyId: key._id,
    scopes: key.scopes,
    lastUsedAt: key.lastUsedAt ?? null,
  };
}

/** Writes "last used" if it is an hour old, so a busy key doesn't cause a write each time. */
export async function noteApiKeyUse(
  { orgId, keyId, lastUsedAt }: ApiCaller,
  now = new Date(),
): Promise<void> {
  const stale = new Date(now.getTime() - LAST_USED_STEP_MS);
  if (lastUsedAt !== null && lastUsedAt > stale) return;
  await withTenant(orgId, () =>
    ApiKeyModel.updateOne(
      // Again in the filter: of many requests at once, one writes.
      { orgId, _id: keyId, $or: [{ lastUsedAt: null }, { lastUsedAt: { $lte: stale } }] },
      { $set: { lastUsedAt: now } },
    ),
  );
}

function record(
  action: AuditAction,
  userId: string,
  key: ApiKeyDocument,
  meta: Record<string, unknown>,
): Promise<void> {
  return audit({
    action,
    actorUserId: userId,
    orgId: key.orgId,
    targetType: 'apiKey',
    targetId: key._id.toString(),
    meta: { name: key.name, prefix: key.prefix, ...meta },
  });
}

function toApiKeyDto(key: ApiKeyDocument, createdBy: string | null): ApiKey {
  return {
    id: key._id.toString(),
    name: key.name,
    prefix: key.prefix,
    scopes: key.scopes,
    createdBy,
    createdAt: key.createdAt.toISOString(),
    expiresAt: key.expiresAt?.toISOString() ?? null,
    lastUsedAt: key.lastUsedAt?.toISOString() ?? null,
  };
}

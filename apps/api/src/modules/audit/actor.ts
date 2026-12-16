// Who did something: a person, or a program with an API key (ADR 0027 §9). Order history,
// the stock ledger and the audit log store it the same way, so it is read and written here.
import { Types } from 'mongoose';
import { ApiKeyModel } from '../api-keys/api-key.model.ts';
import { UserModel } from '../users/user.model.ts';

export type Who = { userId: string } | { keyId: string };

/** At most one of the two is set. Neither: the system, or a customer at the checkout. */
export interface ActorIds {
  actorUserId: Types.ObjectId | null;
  actorKeyId: Types.ObjectId | null;
}

export function actorIds(who: Who | null): ActorIds {
  return {
    actorUserId: who !== null && 'userId' in who ? new Types.ObjectId(who.userId) : null,
    actorKeyId: who !== null && 'keyId' in who ? new Types.ObjectId(who.keyId) : null,
  };
}

export interface ActorName {
  id: string;
  name: string;
  /** Null for an API key. */
  email: string | null;
}

/**
 * Looks up everyone in `entries` at once and returns a function that names one entry's
 * actor; null for nobody, or a user who no longer exists. Runs in the shop's context.
 */
export async function actorNames(
  orgId: Types.ObjectId,
  entries: readonly Partial<Record<keyof ActorIds, Types.ObjectId | null>>[],
): Promise<(entry: Partial<Record<keyof ActorIds, Types.ObjectId | null>>) => ActorName | null> {
  const userIds = new Set(entries.flatMap((e) => (e.actorUserId ? [String(e.actorUserId)] : [])));
  const keyIds = new Set(entries.flatMap((e) => (e.actorKeyId ? [String(e.actorKeyId)] : [])));
  const [users, keys] = await Promise.all([
    userIds.size === 0 ? [] : UserModel.find({ _id: { $in: [...userIds] } }),
    // Revoked keys are kept so that they can still be named here.
    keyIds.size === 0 ? [] : ApiKeyModel.find({ orgId, _id: { $in: [...keyIds] } }),
  ]);
  const byId = new Map<string, ActorName>();
  for (const { _id, name, email } of users) {
    byId.set(_id.toString(), { id: _id.toString(), name, email });
  }
  for (const { _id, name } of keys) {
    byId.set(_id.toString(), { id: _id.toString(), name: `API key "${name}"`, email: null });
  }
  return ({ actorUserId, actorKeyId }) => byId.get(String(actorUserId ?? actorKeyId ?? '')) ?? null;
}

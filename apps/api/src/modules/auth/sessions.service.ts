// Sessions: create on sign-in, rotate on refresh (with reuse detection), list, revoke.
// The design and its reasoning are in ADR 0009.
import { Types } from 'mongoose';
import { getRequestContext } from '../../lib/request-context.ts';
import { AuditAction } from '../audit/audit.model.ts';
import { audit } from '../audit/audit.service.ts';
import { hashToken } from '../../lib/secure-token.ts';
import { newRefreshToken, newSessionKey, parseRefreshToken } from './refresh-token.ts';
import {
  DEMO_SESSION_MS,
  SESSION_IDLE_MS,
  SESSION_MAX_AGE_MS,
  SessionModel,
  type SessionDocument,
} from './session.model.ts';

/**
 * How long after a rotation the token it replaced is still treated as an honest race
 * (two tabs refreshing at once) rather than theft. Short enough that a stolen token is
 * almost never replayed inside it (ADR 0009).
 */
export const REFRESH_GRACE_MS = 10_000;

export interface ClientInfo {
  ip: string;
  userAgent: string;
}

export interface IssuedSession {
  session: SessionDocument;
  refreshToken: string;
}

/** Why a refresh failed. Each one is handled differently by the route. */
export type RefreshFailure =
  /** No usable token, or the session ended (signed out, expired, idle). Sign in again. */
  | 'invalid'
  /** Another request (another tab) just rotated this token. Retry with the new cookie. */
  | 'superseded'
  /** An old token was replayed: the session has been revoked (ADR 0009). */
  | 'reused';

export type RefreshResult =
  | { ok: true; session: SessionDocument; refreshToken: string }
  | { ok: false; reason: RefreshFailure };

/**
 * A new session for a successful sign-in. Always new: no session fixation. A demo
 * visitor's (ADR 0030) lasts an hour, and stores nothing about the visitor's device.
 */
export async function createSession(
  userId: Types.ObjectId,
  client: ClientInfo,
  { demo = false }: { demo?: boolean } = {},
): Promise<IssuedSession> {
  const sessionKey = newSessionKey();
  const { token, secret } = newRefreshToken(sessionKey);
  const now = new Date();
  const session = await SessionModel.create({
    userId,
    sessionKey,
    tokenHash: hashToken(secret),
    lastUsedAt: now,
    expiresAt: new Date(now.getTime() + (demo ? DEMO_SESSION_MS : SESSION_MAX_AGE_MS)),
    userAgent: demo ? '' : client.userAgent.slice(0, 512),
    ip: demo ? '' : client.ip,
    demo,
  });
  return { session, refreshToken: token };
}

/**
 * Exchanges a refresh token for a new one (rotation). The decision table:
 *
 * | presented secret               | session state         | result                 |
 * | ------------------------------ | --------------------- | ---------------------- |
 * | current                        | active                | rotate, ok             |
 * | previous, rotated < 10 s ago   | active                | superseded (no change) |
 * | anything else (older, forged)  | active                | REVOKE, reused         |
 * | anything                       | revoked/expired/idle  | invalid                |
 * | unparseable / unknown key      | -                     | invalid                |
 */
export async function refreshSession(token: string | undefined): Promise<RefreshResult> {
  const parts = parseRefreshToken(token);
  if (parts === undefined) return { ok: false, reason: 'invalid' };

  const presentedHash = hashToken(parts.secret);
  const now = new Date();
  const next = newRefreshToken(parts.sessionKey);

  // The rotation itself: one atomic update that only matches while the presented secret
  // is the current one. Two requests racing with the same token cannot both win: the
  // first changes tokenHash, so the second's filter no longer matches.
  const rotated = await SessionModel.findOneAndUpdate(
    { sessionKey: parts.sessionKey, tokenHash: presentedHash, ...activeAt(now) },
    {
      $set: {
        tokenHash: hashToken(next.secret),
        previousTokenHash: presentedHash,
        rotatedAt: now,
        lastUsedAt: now,
      },
    },
    { returnDocument: 'after' },
  );
  if (rotated !== null) return { ok: true, session: rotated, refreshToken: next.token };

  // No rotation. Work out why, from the session the key points to.
  const session = await SessionModel.findOne({ sessionKey: parts.sessionKey });
  if (session === null || !isActive(session, now)) return { ok: false, reason: 'invalid' };

  const rotatedAt = session.rotatedAt?.getTime() ?? 0;
  if (
    presentedHash === session.previousTokenHash &&
    now.getTime() - rotatedAt <= REFRESH_GRACE_MS
  ) {
    return { ok: false, reason: 'superseded' };
  }

  // A real token of this session (the key proves it) that is no longer current, and not
  // an honest race. Someone is replaying an old token: end the session for everyone.
  await revoke({ _id: session._id, revokedAt: null }, 'refresh-token-reuse');
  getRequestContext()?.log.warn(
    { sessionId: session._id.toString(), userId: session.userId.toString() },
    'Refresh token reuse detected; session revoked',
  );
  await audit({
    action: AuditAction.SESSION_REUSE_DETECTED,
    actorUserId: session.userId,
    targetType: 'session',
    targetId: session._id.toString(),
  });
  return { ok: false, reason: 'reused' };
}

/**
 * Sign-out with a refresh token. Only a current or just-replaced secret can end the
 * session, so a bare session key is not enough to sign someone out.
 */
export async function revokeByRefreshToken(token: string | undefined): Promise<void> {
  const parts = parseRefreshToken(token);
  if (parts === undefined) return;
  const hash = hashToken(parts.secret);
  const session = await SessionModel.findOneAndUpdate(
    {
      sessionKey: parts.sessionKey,
      $or: [{ tokenHash: hash }, { previousTokenHash: hash }],
      revokedAt: null,
    },
    { $set: { revokedAt: new Date(), revokedReason: 'logout' } },
  );
  // A demo visitor's comings and goings are not recorded (ADR 0030).
  if (session !== null && !session.demo) {
    await audit({
      action: AuditAction.LOGOUT,
      actorUserId: session.userId,
      targetType: 'session',
      targetId: session._id.toString(),
    });
  }
}

/** The user's sessions that can still be used, most recently used first. */
export async function listActiveSessions(userId: string): Promise<SessionDocument[]> {
  return SessionModel.find({ userId: new Types.ObjectId(userId), ...activeAt(new Date()) }).sort({
    lastUsedAt: -1,
  });
}

/** True if the session exists and can still be used. For sensitive actions (ADR 0009). */
export async function isSessionActive(sessionId: string): Promise<boolean> {
  if (!Types.ObjectId.isValid(sessionId)) return false;
  const count = await SessionModel.countDocuments({
    _id: new Types.ObjectId(sessionId),
    ...activeAt(new Date()),
  });
  return count === 1;
}

/** Ends one of the user's own sessions. False if it isn't theirs or isn't active. */
export async function revokeOwnSession(userId: string, sessionId: string): Promise<boolean> {
  if (!Types.ObjectId.isValid(sessionId)) return false;
  const result = await revoke(
    {
      _id: new Types.ObjectId(sessionId),
      userId: new Types.ObjectId(userId),
      revokedAt: null,
    },
    'revoked-by-user',
  );
  if (result === 1) {
    await audit({
      action: AuditAction.SESSION_REVOKED,
      actorUserId: userId,
      targetType: 'session',
      targetId: sessionId,
    });
  }
  return result === 1;
}

/** "Sign out other devices": every active session of the user except `keepSessionId`. */
export async function revokeOtherSessions(userId: string, keepSessionId: string): Promise<number> {
  const count = await revoke(
    {
      userId: new Types.ObjectId(userId),
      _id: { $ne: new Types.ObjectId(keepSessionId) },
      revokedAt: null,
    },
    'signed-out-elsewhere',
  );
  await audit({
    action: AuditAction.SESSIONS_REVOKED_OTHERS,
    actorUserId: userId,
    meta: { count },
  });
  return count;
}

/** Ends every session of the user (after a password reset). Returns how many were active. */
export async function revokeAllSessions(userId: Types.ObjectId, reason: string): Promise<number> {
  return revoke({ userId, revokedAt: null }, reason);
}

/** Filter for sessions usable at `now`: not revoked, not expired, not idle too long. */
function activeAt(now: Date) {
  return {
    revokedAt: null,
    expiresAt: { $gt: now },
    lastUsedAt: { $gt: new Date(now.getTime() - SESSION_IDLE_MS) },
  };
}

function isActive(session: SessionDocument, now: Date): boolean {
  return (
    session.revokedAt === null &&
    session.expiresAt > now &&
    session.lastUsedAt.getTime() > now.getTime() - SESSION_IDLE_MS
  );
}

async function revoke(filter: Record<string, unknown>, reason: string): Promise<number> {
  const result = await SessionModel.updateMany(filter, {
    $set: { revokedAt: new Date(), revokedReason: reason },
  });
  return result.modifiedCount;
}

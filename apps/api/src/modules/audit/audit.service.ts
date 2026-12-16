// Writing audit events. Called from services, never from routes, so an event is recorded
// however the action was triggered.
import type { Types } from 'mongoose';
import { getRequestContext } from '../../lib/request-context.ts';
import { AuditEventModel, type AuditAction } from './audit.model.ts';

export interface AuditInput {
  action: AuditAction;
  actorUserId?: Types.ObjectId | string | null | undefined;
  /** Instead of a user: the API key that did it. */
  actorKeyId?: Types.ObjectId | null | undefined;
  orgId?: Types.ObjectId | string | null | undefined;
  targetType?: string | undefined;
  targetId?: string | undefined;
  meta?: Record<string, unknown> | undefined;
}

/**
 * Records an event with the current request's IP, user agent and request ID.
 *
 * A failure to write is logged at error level but does not fail the user's request: the
 * action itself (a sign-in, a revocation) has already happened, and refusing it now would
 * not undo it. The error log still makes the gap visible.
 */
export async function audit(input: AuditInput): Promise<void> {
  const context = getRequestContext();
  try {
    await AuditEventModel.create({
      action: input.action,
      actorUserId: input.actorUserId ?? null,
      actorKeyId: input.actorKeyId ?? null,
      orgId: input.orgId ?? null,
      targetType: input.targetType ?? null,
      targetId: input.targetId ?? null,
      ip: context?.ip ?? '',
      userAgent: context?.userAgent ?? '',
      requestId: context?.requestId ?? '',
      meta: input.meta ?? {},
      at: new Date(),
    });
  } catch (error) {
    context?.log.error({ err: error, audit: input.action }, 'Failed to write audit event');
  }
}

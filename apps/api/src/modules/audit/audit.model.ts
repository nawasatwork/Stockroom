// Security-relevant events: who did what, when, from where (M1 design note).
import { model, Schema, type InferSchemaType } from 'mongoose';

/** Every action we record. A closed list, so reports and alerts can rely on the names. */
export const AuditAction = {
  USER_REGISTERED: 'user.registered',
  EMAIL_VERIFIED: 'email.verified',
  PASSWORD_RESET_REQUESTED: 'password.reset_requested',
  PASSWORD_RESET: 'password.reset',
  LOGIN_SUCCEEDED: 'login.succeeded',
  LOGIN_FAILED: 'login.failed',
  LOGIN_LOCKED_OUT: 'login.locked_out',
  LOGOUT: 'logout',
  SESSION_REUSE_DETECTED: 'session.reuse_detected',
  SESSION_REVOKED: 'session.revoked',
  SESSIONS_REVOKED_OTHERS: 'sessions.revoked_others',
  ORG_CREATED: 'org.created',
  ORG_UPDATED: 'org.updated',
  MEMBER_ROLE_CHANGED: 'member.role_changed',
  MEMBER_REMOVED: 'member.removed',
  MEMBER_LEFT: 'member.left',
  MEMBER_INVITED: 'member.invited',
  INVITE_REVOKED: 'invite.revoked',
  MEMBER_JOINED: 'member.joined',
  PRODUCT_CREATED: 'product.created',
  PRODUCT_UPDATED: 'product.updated',
  PRODUCT_IMAGE_ADDED: 'product.image_added',
  PRODUCT_IMAGE_REMOVED: 'product.image_removed',
  VARIANT_CREATED: 'variant.created',
  VARIANT_UPDATED: 'variant.updated',
  VARIANT_ARCHIVED: 'variant.archived',
  IMPORT_APPLIED: 'import.applied',
  ORDER_PLACED: 'order.placed',
  ORDER_STATUS_CHANGED: 'order.status_changed',
  PAYMENT_LATE_REFUNDED: 'payment.late_refunded',
  PAYMENT_REFUND_REQUESTED: 'payment.refund_requested',
  PAYMENT_REFUND_FAILED: 'payment.refund_failed',
  WEBHOOK_CREATED: 'webhook.created',
  WEBHOOK_UPDATED: 'webhook.updated',
  WEBHOOK_DELETED: 'webhook.deleted',
  WEBHOOK_SECRET_REPLACED: 'webhook.secret_replaced',
  WEBHOOK_DISABLED: 'webhook.disabled',
  API_KEY_CREATED: 'api_key.created',
  API_KEY_REVOKED: 'api_key.revoked',
} as const;
export type AuditAction = (typeof AuditAction)[keyof typeof AuditAction];

/** Kept for a year, then deleted automatically (TTL index): enough for any investigation. */
export const AUDIT_RETENTION_SECONDS = 365 * 24 * 60 * 60;

const auditEventSchema = new Schema(
  {
    action: { type: String, required: true, enum: Object.values(AuditAction) },
    /** The organisation it happened in (from PR 7). Null for account-level events. */
    orgId: { type: Schema.Types.ObjectId, default: null },
    /** Who did it, when known. A failed sign-in for an unknown email has no actor. */
    actorUserId: { type: Schema.Types.ObjectId, default: null },
    /** Instead of a user: the API key that did it (ADR 0027). */
    actorKeyId: { type: Schema.Types.ObjectId, default: null },
    targetType: { type: String, default: null },
    targetId: { type: String, default: null },
    ip: { type: String, default: '' },
    userAgent: { type: String, default: '' },
    /** Links the event to the request's log lines. */
    requestId: { type: String, default: '' },
    /** Small, non-secret details, e.g. { emailHash } for failed sign-ins. */
    meta: { type: Schema.Types.Mixed, default: {} },
    at: { type: Date, required: true },
  },
  { versionKey: false },
);

// The org audit page: newest first, paged by _id (which grows with time).
auditEventSchema.index({ orgId: 1, _id: -1 });
auditEventSchema.index({ actorUserId: 1, at: -1 });
auditEventSchema.index({ at: 1 }, { expireAfterSeconds: AUDIT_RETENTION_SECONDS });

export type AuditEventFields = InferSchemaType<typeof auditEventSchema>;

export const AuditEventModel = model('AuditEvent', auditEventSchema);

// One document per signed-in device (ADR 0009). The refresh token is rotated on every
// refresh; this document keeps the hash of the current secret and of the one before it.
import { model, Schema, type HydratedDocumentFromSchema, type InferSchemaType } from 'mongoose';

/** A session ends 30 days after sign-in at the latest, however active it is. */
export const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** ...and after 7 days without a refresh (the device was not used). */
export const SESSION_IDLE_MS = 7 * 24 * 60 * 60 * 1000;

/** A demo visitor's session ends one hour after it started (ADR 0030). */
export const DEMO_SESSION_MS = 60 * 60 * 1000;

const sessionSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    /**
     * Identifies the session inside its refresh tokens (refresh-token.ts). Sparse because
     * sessions created before this field existed (2026-12-10, test sign-ins only) have none;
     * they can no longer refresh and the TTL index removes them within 30 days.
     */
    sessionKey: { type: String, required: true, unique: true, sparse: true },
    /** SHA-256 of the current refresh secret. The secret itself is never stored. */
    tokenHash: { type: String, required: true },
    /** SHA-256 of the secret this one replaced: the two-tab grace window (ADR 0009). */
    previousTokenHash: { type: String, default: null },
    rotatedAt: { type: Date, default: null },
    lastUsedAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date, default: null },
    revokedReason: { type: String, default: null },
    /** Shown in the session list ("Chrome on Windows"), and useful after an incident. */
    userAgent: { type: String, default: '' },
    ip: { type: String, default: '' },
    /**
     * A visitor looking around the demo (ADR 0030): read-only, one hour, and neither the
     * address nor the browser is kept, since every visitor shares one account.
     */
    demo: { type: Boolean, default: false },
  },
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false },
);

// MongoDB deletes each session soon after expiresAt (a TTL index), so dead sessions
// don't pile up. Revoked sessions stay until then, for the audit trail.
sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export type SessionFields = InferSchemaType<typeof sessionSchema>;
export type SessionDocument = HydratedDocumentFromSchema<typeof sessionSchema>;

export const SessionModel = model('Session', sessionSchema);

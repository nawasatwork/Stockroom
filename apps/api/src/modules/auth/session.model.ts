// One document per signed-in device (ADR 0009). It holds the hash of the device's current
// refresh token; the next PR adds rotation (previousTokenHash) and reuse detection.
import { model, Schema, type HydratedDocumentFromSchema, type InferSchemaType } from 'mongoose';

/** A session ends 30 days after sign-in at the latest, however active it is. */
export const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const sessionSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    /** SHA-256 of the current refresh token. The token itself is never stored. */
    tokenHash: { type: String, required: true, unique: true },
    /** SHA-256 of the token this one replaced, for reuse detection (next PR). */
    previousTokenHash: { type: String, default: null, index: true },
    rotatedAt: { type: Date, default: null },
    lastUsedAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date, default: null },
    revokedReason: { type: String, default: null },
    /** Shown in the session list ("Chrome on Windows"), and useful after an incident. */
    userAgent: { type: String, default: '' },
    ip: { type: String, default: '' },
  },
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false },
);

// MongoDB deletes each session soon after expiresAt (a TTL index), so dead sessions
// don't pile up. Revoked sessions stay until then, for the audit trail.
sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export type SessionFields = InferSchemaType<typeof sessionSchema>;
export type SessionDocument = HydratedDocumentFromSchema<typeof sessionSchema>;

export const SessionModel = model('Session', sessionSchema);

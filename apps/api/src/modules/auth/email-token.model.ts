// Single-use tokens sent in emailed links (ADR 0014). Only a SHA-256 of the token is
// stored, like every token we send (M1 design note).
import { model, Schema, type InferSchemaType } from 'mongoose';

export const EmailTokenPurpose = {
  VERIFY_EMAIL: 'verify-email',
  RESET_PASSWORD: 'reset-password',
} as const;
export type EmailTokenPurpose = (typeof EmailTokenPurpose)[keyof typeof EmailTokenPurpose];

/** How long each link works. Reset is short because it grants the account. */
export const EMAIL_TOKEN_TTL_MS: Record<EmailTokenPurpose, number> = {
  'verify-email': 24 * 60 * 60 * 1000,
  'reset-password': 30 * 60 * 1000,
};

const emailTokenSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    purpose: { type: String, required: true, enum: Object.values(EmailTokenPurpose) },
    tokenHash: { type: String, required: true, unique: true },
    /** MongoDB deletes the document soon after this (TTL index); the code checks it too. */
    expiresAt: { type: Date, required: true },
    /** Set when the link is used. A used token never works again. */
    usedAt: { type: Date, default: null },
  },
  { timestamps: true, versionKey: false },
);

emailTokenSchema.index({ userId: 1, purpose: 1 });
emailTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export type EmailTokenFields = InferSchemaType<typeof emailTokenSchema>;

export const EmailTokenModel = model('EmailToken', emailTokenSchema, 'emailTokens');

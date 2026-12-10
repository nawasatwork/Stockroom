// An invitation to join an organisation. The first real tenant-scoped model (ADR 0012):
// every query must name the current org, except the one deliberate unscoped lookup by
// token when an invite is accepted.
import { model, Schema, type HydratedDocumentFromSchema } from 'mongoose';
import { tenantScoped } from '../../db/tenant-scoped.ts';

/** How long an invite link works. */
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const inviteSchema = new Schema(
  {
    // Declared here for the TypeScript type; the tenantScoped plugin enforces it.
    orgId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    email: { type: String, required: true },
    role: { type: String, required: true, enum: ['admin', 'staff'] as const },
    /** SHA-256 of the token in the link; the token itself is never stored. */
    tokenHash: { type: String, required: true },
    invitedBy: { type: Schema.Types.ObjectId, required: true },
    /** MongoDB deletes the invite soon after this (TTL index); the code checks it too. */
    expiresAt: { type: Date, required: true },
    acceptedAt: { type: Date, default: null },
  },
  { timestamps: true, versionKey: false },
);

inviteSchema.plugin(tenantScoped);

// Tenant-scoped indexes start with orgId (ADR 0012)...
inviteSchema.index({ orgId: 1, email: 1 });
// ...except this one: accepting an invite starts from the token alone, with no org yet.
inviteSchema.index({ tokenHash: 1 }, { unique: true });
inviteSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export type InviteDocument = HydratedDocumentFromSchema<typeof inviteSchema>;

export const InviteModel = model('Invite', inviteSchema, 'invites');

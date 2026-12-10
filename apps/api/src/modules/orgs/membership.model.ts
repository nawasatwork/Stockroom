// Who belongs to which organisation, with which role. Global, not tenant-scoped
// (ADR 0012): it is what decides the tenant in the first place.
import { model, Schema, type HydratedDocumentFromSchema } from 'mongoose';

export const ROLES = ['owner', 'admin', 'staff'] as const;

const membershipSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, required: true },
    userId: { type: Schema.Types.ObjectId, required: true },
    role: { type: String, required: true, enum: ROLES },
  },
  { timestamps: true, versionKey: false },
);

// One membership per user per org; and "which orgs am I in" for /me.
membershipSchema.index({ orgId: 1, userId: 1 }, { unique: true });
membershipSchema.index({ userId: 1 });

export type MembershipDocument = HydratedDocumentFromSchema<typeof membershipSchema>;

export const MembershipModel = model('Membership', membershipSchema, 'memberships');

// An organisation is one tenant: a shop. Global, not tenant-scoped (ADR 0012).
import type { Org } from '@stockroom/shared';
import { model, Schema, type HydratedDocumentFromSchema } from 'mongoose';

const organisationSchema = new Schema(
  {
    name: { type: String, required: true },
    /** Readable, unique identifier ("acme-supplies"). The API addresses orgs by id. */
    slug: { type: String, required: true, unique: true },
    createdBy: { type: Schema.Types.ObjectId, required: true },
    /**
     * Bumped by every transaction that changes memberships. Not read anywhere: writing it
     * makes concurrent membership changes in one org conflict, so MongoDB retries one of
     * them instead of letting both commit (the "last owner" race, M1 design note).
     */
    membershipVersion: { type: Number, default: 0 },
  },
  { timestamps: true, versionKey: false },
);

export type OrganisationDocument = HydratedDocumentFromSchema<typeof organisationSchema>;

export const OrganisationModel = model('Organisation', organisationSchema, 'organisations');

export function toOrgDto(org: OrganisationDocument): Org {
  return {
    id: org._id.toString(),
    name: org.name,
    slug: org.slug,
    createdAt: org.createdAt.toISOString(),
  };
}

// An organisation is one tenant: a shop. Global, not tenant-scoped (ADR 0012).
import { CURRENCIES, type Org } from '@stockroom/shared';
import { model, Schema, type HydratedDocumentFromSchema } from 'mongoose';

const organisationSchema = new Schema(
  {
    name: { type: String, required: true },
    /** Readable, unique identifier ("acme-supplies"). The API addresses orgs by id. */
    slug: { type: String, required: true, unique: true },
    createdBy: { type: Schema.Types.ObjectId, required: true },
    /**
     * ISO 4217 code for every price in the shop (ADR 0015). Shops created before M2 have
     * no value stored; Mongoose fills in the default when it reads them.
     */
    currency: { type: String, enum: CURRENCIES, default: 'USD', required: true },
    /** Whether the public shop page is live. Off until the owner opens it. */
    shopOpen: { type: Boolean, default: false, required: true },
    /**
     * Bumped by every transaction that changes memberships. Not read anywhere: writing it
     * makes concurrent membership changes in one org conflict, so MongoDB retries one of
     * them instead of letting both commit (the "last owner" race, M1 design note).
     */
    membershipVersion: { type: Number, default: 0 },
    /** The public demo's shop (ADR 0030): a visitor can look around it, and it is reset nightly. */
    demo: { type: Boolean, default: false },
    /** When the nightly reset last ran; the next is due after 03:00 UTC (demo-shop.ts). */
    demoResetAt: { type: Date, default: null },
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
    currency: org.currency,
    shopOpen: org.shopOpen,
    createdAt: org.createdAt.toISOString(),
  };
}

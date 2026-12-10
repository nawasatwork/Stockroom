// A sellable variant of a product: its own SKU, price and stock. Tenant-scoped (ADR 0012).
// Stock is here, not on the product, because it changes on its own and often concurrently
// (ADR 0016): every change is a conditional atomic update on this one document.
import type { Variant } from '@stockroom/shared';
import { model, Schema, type HydratedDocumentFromSchema } from 'mongoose';
import { tenantScoped } from '../../db/tenant-scoped.ts';

const variantSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    productId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    /** As the shop typed it ("TS-Blue-XL"). */
    sku: { type: String, required: true },
    /** `sku.toLowerCase()`: what uniqueness and search use. */
    skuKey: { type: String, required: true },
    title: { type: String, default: '' },
    /** Integer minor units in the shop's currency (ADR 0015). */
    priceMinor: { type: Number, required: true, min: 0 },
    /** Physically in the shop. Never below `reserved` (ADR 0016). */
    onHand: { type: Number, default: 0, min: 0 },
    /** Held by pending orders. */
    reserved: { type: Number, default: 0, min: 0 },
    position: { type: Number, default: 0 },
    /** Archived variants are kept for old orders and the ledger, but not sold. */
    archivedAt: { type: Date, default: null },
  },
  { timestamps: true, versionKey: false },
);

variantSchema.plugin(tenantScoped);

// SKUs are unique per shop, ignoring case. Archived variants keep their SKU, so a retired
// SKU isn't silently reused for something else.
variantSchema.index({ orgId: 1, skuKey: 1 }, { unique: true });
variantSchema.index({ orgId: 1, productId: 1, position: 1 });

export type VariantDocument = HydratedDocumentFromSchema<typeof variantSchema>;

export const VariantModel = model('Variant', variantSchema, 'variants');

export function toVariantDto(variant: VariantDocument): Variant {
  return {
    id: variant._id.toString(),
    productId: variant.productId.toString(),
    sku: variant.sku,
    title: variant.title,
    priceMinor: variant.priceMinor,
    onHand: variant.onHand,
    reserved: variant.reserved,
    available: variant.onHand - variant.reserved,
    position: variant.position,
    archived: variant.archivedAt !== null,
  };
}

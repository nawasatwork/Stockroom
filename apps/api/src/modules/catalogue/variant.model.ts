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

/**
 * What toVariantDto reads. A full document has it all; a `.lean()` read (plain data, for the
 * product lists: see load/README.md) gets no schema defaults, so a field added to the schema
 * after a variant was saved can be missing there. Those are optional here and read with
 * their default.
 */
export type VariantData = Pick<VariantDocument, '_id' | 'productId' | 'sku' | 'priceMinor'> & {
  title?: string | null;
  onHand?: number | null;
  reserved?: number | null;
  position?: number | null;
  archivedAt?: Date | null;
};

export function toVariantDto(variant: VariantData): Variant {
  const onHand = variant.onHand ?? 0;
  const reserved = variant.reserved ?? 0;
  return {
    id: variant._id.toString(),
    productId: variant.productId.toString(),
    sku: variant.sku,
    title: variant.title ?? '',
    priceMinor: variant.priceMinor,
    onHand,
    reserved,
    available: onHand - reserved,
    position: variant.position ?? 0,
    archived: (variant.archivedAt ?? null) !== null,
  };
}

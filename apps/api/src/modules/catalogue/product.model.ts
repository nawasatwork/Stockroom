// A product a shop sells. Tenant-scoped (ADR 0012). Prices and stock live on its variants.
import { IMAGE_CONTENT_TYPES, productStatusSchema } from '@stockroom/shared';
import { model, Schema, type HydratedDocumentFromSchema } from 'mongoose';
import { tenantScoped } from '../../db/tenant-scoped.ts';

/** An image that passed the upload checks (ADR 0018). Its URL is signed when read. */
const productImageSchema = new Schema({
  /** Where it is in the bucket: `orgs/<orgId>/products/<productId>/<random>`. */
  key: { type: String, required: true },
  contentType: { type: String, enum: IMAGE_CONTENT_TYPES, required: true },
  size: { type: Number, required: true },
});

const productSchema = new Schema(
  {
    // Declared here for the TypeScript type; the tenantScoped plugin enforces it.
    orgId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    name: { type: String, required: true },
    /** For sorting by name without collation surprises. Always `name.toLowerCase()`. */
    nameLower: { type: String, required: true },
    /** Lowercased words of the name, for prefix search (design note, "Pagination and search"). */
    searchTokens: { type: [String], default: [] },
    description: { type: String, default: '' },
    status: { type: String, enum: productStatusSchema.options, default: 'draft', required: true },
    /** In display order; the first is the main image. At most MAX_IMAGES_PER_PRODUCT. */
    images: { type: [productImageSchema], default: [] },
  },
  { timestamps: true, versionKey: false },
);

productSchema.plugin(tenantScoped);

// Every index starts with orgId (ADR 0012). One per sort order, with _id as tie-breaker so
// cursor pages never skip or repeat a product.
productSchema.index({ orgId: 1, createdAt: -1, _id: -1 });
productSchema.index({ orgId: 1, nameLower: 1, _id: 1 });
productSchema.index({ orgId: 1, searchTokens: 1 });

export type ProductDocument = HydratedDocumentFromSchema<typeof productSchema>;

export const ProductModel = model('Product', productSchema, 'products');

/**
 * "Blue T-shirt (XL)" → ["blue", "t", "shirt", "xl"]. Letters and digits of any script;
 * everything else separates words. Search matches each typed word as a prefix of one.
 */
export function searchTokensOf(text: string): string[] {
  const words =
    text
      .toLowerCase()
      .normalize('NFKC')
      .match(/[\p{L}\p{N}]+/gu) ?? [];
  return [...new Set(words)];
}

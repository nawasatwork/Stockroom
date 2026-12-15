// Products, variants and stock (M2 design note; money per ADR 0015, stock per ADR 0016).
import { z } from 'zod';
import { moneyMinorSchema } from './money.ts';

/** `draft` is hidden from the public shop; `archived` is retired but kept for old orders. */
export const productStatusSchema = z.enum(['draft', 'active', 'archived']);
export type ProductStatus = z.infer<typeof productStatusSchema>;

/** Most stock a variant can hold; keeps every sum far inside safe integers. */
export const MAX_STOCK = 1_000_000;

/** At most this many available counts as "low" in filters and on the shop page. */
export const LOW_STOCK = 5;

/**
 * A SKU: letters, digits and `. _ - /`, starting with a letter or digit. Unique per shop,
 * ignoring case ("ab-1" and "AB-1" are the same SKU).
 */
export const skuSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._\-/]*$/, 'Use letters, digits and . _ - / only');

export const MAX_PRODUCT_NAME_LENGTH = 200;
export const MAX_DESCRIPTION_LENGTH = 5000;
export const MAX_VARIANT_TITLE_LENGTH = 100;
const productNameSchema = z.string().trim().min(1).max(MAX_PRODUCT_NAME_LENGTH);
const descriptionSchema = z.string().trim().max(MAX_DESCRIPTION_LENGTH);
const variantTitleSchema = z.string().trim().max(MAX_VARIANT_TITLE_LENGTH);
const stockSchema = z.int().min(0).max(MAX_STOCK);

export const variantSchema = z.object({
  id: z.string(),
  productId: z.string(),
  sku: z.string(),
  /** "Red / L"; empty for a product with a single variant. */
  title: z.string(),
  priceMinor: moneyMinorSchema,
  /** Physically in the shop. */
  onHand: z.int(),
  /** Held by pending orders (ADR 0016). */
  reserved: z.int(),
  /** `onHand - reserved`: what can still be sold. */
  available: z.int(),
  position: z.int(),
  archived: z.boolean(),
});
export type Variant = z.infer<typeof variantSchema>;

// Images (ADR 0018). Uploaded straight to storage with a presigned URL, checked by the API,
// and shown through signed URLs that change once a day: store image ids, never URLs.

/** No SVG: it can carry scripts. */
export const IMAGE_CONTENT_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export const imageContentTypeSchema = z.enum(IMAGE_CONTENT_TYPES);
export type ImageContentType = z.infer<typeof imageContentTypeSchema>;

export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
export const MAX_IMAGES_PER_PRODUCT = 8;
/** Every image of one shop together, so the free storage can't be used up by one shop. */
export const SHOP_STORAGE_BYTES = 50 * 1024 * 1024;

export const productImageSchema = z.object({
  id: z.string(),
  /** Signed, valid for days, the same all day; null if storage isn't configured. */
  url: z.string().nullable(),
  contentType: imageContentTypeSchema,
  size: z.int(),
});
export type ProductImage = z.infer<typeof productImageSchema>;

export const imageUploadRequestSchema = z.object({
  contentType: imageContentTypeSchema,
  size: z.int().min(1).max(MAX_IMAGE_BYTES, { error: 'Images can be 2 MB at most' }),
});
export type ImageUploadRequest = z.infer<typeof imageUploadRequestSchema>;

/**
 * PUT the file to `url` with exactly this Content-Type, within minutes; the size was
 * signed in too. Then add it to the product with `uploadId`.
 */
export const imageUploadResponseSchema = z.object({
  uploadId: z.string(),
  url: z.url(),
  contentType: imageContentTypeSchema,
  expiresAt: z.iso.datetime(),
});
export type ImageUploadResponse = z.infer<typeof imageUploadResponseSchema>;

export const addImageRequestSchema = z.object({
  uploadId: z.string().regex(/^[0-9a-f]{24}$/, 'Must be an upload id'),
});
export type AddImageRequest = z.infer<typeof addImageRequestSchema>;

/** Every image id of the product, in the new order; the first is the main image. */
export const reorderImagesRequestSchema = z.object({
  imageIds: z
    .array(z.string().regex(/^[0-9a-f]{24}$/, 'Must be an image id'))
    .min(1)
    .max(MAX_IMAGES_PER_PRODUCT),
});
export type ReorderImagesRequest = z.infer<typeof reorderImagesRequestSchema>;

export const productSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  status: productStatusSchema,
  /** In position order, archived variants last. */
  variants: z.array(variantSchema),
  /** In display order; the first is the main image. */
  images: z.array(productImageSchema),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type Product = z.infer<typeof productSchema>;

export const createVariantRequestSchema = z.object({
  sku: skuSchema,
  title: variantTitleSchema.default(''),
  priceMinor: moneyMinorSchema,
  /** Opening stock, recorded in the ledger as an adjustment. */
  onHand: stockSchema.default(0),
});
export type CreateVariantRequest = z.input<typeof createVariantRequestSchema>;

export const createProductRequestSchema = z.object({
  name: productNameSchema,
  description: descriptionSchema.default(''),
  status: productStatusSchema.default('draft'),
  /** Every product has at least one variant; a simple product has exactly one. */
  variant: createVariantRequestSchema,
});
export type CreateProductRequest = z.input<typeof createProductRequestSchema>;

const atLeastOne = (changes: Record<string, unknown>) =>
  Object.values(changes).some((value) => value !== undefined);

export const updateProductRequestSchema = z
  .object({
    name: productNameSchema.optional(),
    description: descriptionSchema.optional(),
    status: productStatusSchema.optional(),
  })
  .refine(atLeastOne, { error: 'Change at least one field' });
export type UpdateProductRequest = z.infer<typeof updateProductRequestSchema>;

/** Stock is not here: it only changes through adjustments and orders, with a ledger entry. */
export const updateVariantRequestSchema = z
  .object({
    sku: skuSchema.optional(),
    title: variantTitleSchema.optional(),
    priceMinor: moneyMinorSchema.optional(),
  })
  .refine(atLeastOne, { error: 'Change at least one field' });
export type UpdateVariantRequest = z.infer<typeof updateVariantRequestSchema>;

export const stockAdjustmentRequestSchema = z.object({
  /** Units added (positive) or removed (negative). */
  delta: z
    .int()
    .min(-MAX_STOCK)
    .max(MAX_STOCK)
    .refine((delta) => delta !== 0, { error: 'Must not be zero' }),
  /** Why: "stock count", "damaged", "new delivery". */
  note: z.string().trim().min(1).max(200),
});
export type StockAdjustmentRequest = z.infer<typeof stockAdjustmentRequestSchema>;

/** Base64url-encoded position in a sorted list; opaque to clients. */
const cursorSchema = z
  .string()
  .max(200)
  .regex(/^[A-Za-z0-9_-]+$/, 'Must be a cursor from a previous page');

export const productsQuerySchema = z.object({
  /** Words of the name (each matched as a prefix), or the start of a SKU. */
  q: z.string().trim().max(100).optional(),
  status: productStatusSchema.optional(),
  /** `in`: something to sell; `low`: some variant has 1–5 available; `out`: nothing. */
  stock: z.enum(['in', 'low', 'out']).optional(),
  sort: z.enum(['newest', 'name']).default('newest'),
  cursor: cursorSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type ProductsQuery = z.infer<typeof productsQuerySchema>;

export const productsResponseSchema = z.object({
  products: z.array(productSchema),
  /** Pass back as `cursor` for the next page; null on the last page. */
  nextCursor: z.string().nullable(),
});
export type ProductsResponse = z.infer<typeof productsResponseSchema>;

export const stockMovementReasonSchema = z.enum([
  'adjustment',
  'order_placed',
  'order_paid',
  'order_cancelled',
  'order_expired',
  'order_refunded',
  'import',
]);
export type StockMovementReason = z.infer<typeof stockMovementReasonSchema>;

export const stockMovementSchema = z.object({
  id: z.string(),
  variantId: z.string(),
  productId: z.string(),
  onHandDelta: z.int(),
  reservedDelta: z.int(),
  reason: stockMovementReasonSchema,
  orderId: z.string().nullable(),
  /** Who did it; null for the system (an expired hold) or a user who no longer exists. */
  actor: z.object({ id: z.string(), name: z.string() }).nullable(),
  note: z.string(),
  at: z.iso.datetime(),
});
export type StockMovement = z.infer<typeof stockMovementSchema>;

/** Newest first. Pass `nextCursor` back as `before`; null on the last page. */
export const stockMovementsQuerySchema = z.object({
  variantId: z
    .string()
    .regex(/^[0-9a-f]{24}$/, 'Must be a variant id')
    .optional(),
  before: z
    .string()
    .regex(/^[0-9a-f]{24}$/, 'Must be a cursor from a previous page')
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type StockMovementsQuery = z.infer<typeof stockMovementsQuerySchema>;

export const stockMovementsResponseSchema = z.object({
  movements: z.array(stockMovementSchema),
  nextCursor: z.string().nullable(),
});
export type StockMovementsResponse = z.infer<typeof stockMovementsResponseSchema>;

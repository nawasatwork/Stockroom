// What the public API (/api/v1) accepts and answers (ADR 0029).
//
// Kept apart from the dashboard's shapes on purpose: other people's programs depend on
// these. Fields may be added. Nothing is removed or changes its meaning.
import { z } from 'zod';
import { productStatusSchema, skuSchema } from './catalogue.ts';
import { currencySchema, moneyMinorSchema } from './money.ts';
import { orderSourceSchema, orderStatusSchema } from './orders.ts';

export const v1ShopSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  /** Every amount in the API is in this currency's smallest unit. */
  currency: currencySchema,
  /** Whether the public shop page is open. */
  open: z.boolean(),
});
export type V1Shop = z.infer<typeof v1ShopSchema>;

export const v1VariantSchema = z.object({
  id: z.string(),
  productId: z.string(),
  sku: z.string(),
  /** "Red / L"; empty for a product with a single variant. */
  title: z.string(),
  priceMinor: moneyMinorSchema,
  onHand: z.int(),
  /** Held by orders that aren't paid yet. */
  reserved: z.int(),
  /** What can still be sold: `onHand - reserved`. */
  available: z.int(),
  archived: z.boolean(),
});
export type V1Variant = z.infer<typeof v1VariantSchema>;

export const v1ProductSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  status: productStatusSchema,
  variants: z.array(v1VariantSchema),
  /** The first is the main image. The addresses change daily: store the ids. */
  images: z.array(z.object({ id: z.string(), url: z.string().nullable() })),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type V1Product = z.infer<typeof v1ProductSchema>;

/** The same names as in webhook messages (docs/WEBHOOKS.md), plus the customer. */
export const v1OrderSchema = z.object({
  id: z.string(),
  /** Per shop, from 1001: what staff and customers quote. */
  number: z.int(),
  source: orderSourceSchema,
  status: orderStatusSchema,
  customer: z.object({ name: z.string(), email: z.string().nullable() }),
  currency: currencySchema,
  totalMinor: moneyMinorSchema,
  /** As they were when the order was placed. */
  lines: z.array(
    z.object({
      variantId: z.string(),
      productId: z.string(),
      sku: z.string(),
      name: z.string(),
      title: z.string(),
      unitPriceMinor: moneyMinorSchema,
      quantity: z.int(),
      lineTotalMinor: moneyMinorSchema,
    }),
  ),
  placedAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  /** While pending: when the reserved stock is released if the order isn't paid. */
  holdUntil: z.iso.datetime().nullable(),
});
export type V1Order = z.infer<typeof v1OrderSchema>;

/** Every list looks like this. Pass `nextCursor` back as `cursor`; null on the last page. */
export function v1ListSchema<T extends z.ZodType>(item: T) {
  return z.object({ data: z.array(item), nextCursor: z.string().nullable() });
}

const limitSchema = z.coerce.number().int().min(1).max(100).default(25);

// Strict: a mistyped filter is refused. Ignoring it would answer with everything, and the
// caller would think it was filtered.

/** Newest first. */
export const v1ProductsQuerySchema = z.strictObject({
  /** Words of the name (each matched as a prefix), or the start of a SKU. */
  q: z.string().trim().max(100).optional(),
  status: productStatusSchema.optional(),
  cursor: z
    .string()
    .max(200)
    .regex(/^[A-Za-z0-9_-]+$/, 'Must be a cursor from a previous page')
    .optional(),
  limit: limitSchema,
});

/** The variant with exactly this SKU, ignoring case: a list of one or none. */
export const v1VariantsQuerySchema = z.strictObject({ sku: skuSchema });

/** Newest first. */
export const v1OrdersQuerySchema = z.strictObject({
  status: orderStatusSchema.optional(),
  cursor: z
    .string()
    .regex(/^[1-9]\d{0,14}$/, 'Must be a cursor from a previous page')
    .optional(),
  limit: limitSchema,
});

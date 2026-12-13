// The public shop: what anyone can see and do on /shop/:slug without signing in (M2 design
// note, "Public shop"). Only what a customer needs: no SKUs, no exact stock, no internal ids
// beyond what the cart must send back.
import { z } from 'zod';
import { emailSchema } from './auth.ts';
import { LOW_STOCK } from './catalogue.ts';
import { currencySchema, moneyMinorSchema } from './money.ts';
import { customerNameSchema, orderLinesSchemaWith, orderStatusSchema } from './orders.ts';
import { customerPaymentSchema, paymentProviderNameSchema } from './payments.ts';

/**
 * Units of one variant per checkout. Low on purpose: the main abuse of a public checkout is
 * holding stock without paying (design note), and a real customer rarely needs more.
 */
export const CHECKOUT_MAX_LINE_QUANTITY = 10;

/** Pending (unpaid, still held) checkout orders one email may have in one shop. */
export const MAX_PENDING_CHECKOUTS = 3;

export const shopSchema = z.object({
  name: z.string(),
  slug: z.string(),
  currency: currencySchema,
  /** Online payment at checkout (M3); null when payments are off. */
  payments: z.object({ provider: paymentProviderNameSchema }).nullable(),
});
export type Shop = z.infer<typeof shopSchema>;

/**
 * How much is left, as a customer sees it: the exact number only when it is low ("only 3
 * left"), so the shop's stock levels aren't published.
 */
export const availabilitySchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('in_stock') }),
  z.object({ state: z.literal('low'), left: z.int().min(1) }),
  z.object({ state: z.literal('sold_out') }),
]);
export type Availability = z.infer<typeof availabilitySchema>;

export function availabilityOf(available: number): Availability {
  if (available <= 0) return { state: 'sold_out' };
  if (available <= LOW_STOCK) return { state: 'low', left: available };
  return { state: 'in_stock' };
}

export const shopVariantSchema = z.object({
  id: z.string(),
  /** "Red / L"; empty for a product with a single variant. */
  title: z.string(),
  priceMinor: moneyMinorSchema,
  availability: availabilitySchema,
});
export type ShopVariant = z.infer<typeof shopVariantSchema>;

export const shopProductSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  /** Signed image URLs in display order; empty when storage is off. */
  images: z.array(z.object({ id: z.string(), url: z.string() })),
  /** Variants for sale, in position order. */
  variants: z.array(shopVariantSchema),
});
export type ShopProduct = z.infer<typeof shopProductSchema>;

/** Active products by name. Pass `nextCursor` back as `cursor`; null on the last page. */
export const shopProductsQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  cursor: z
    .string()
    .max(200)
    .regex(/^[A-Za-z0-9_-]+$/, 'Must be a cursor from a previous page')
    .optional(),
  limit: z.coerce.number().int().min(1).max(50).default(24),
});
export type ShopProductsQuery = z.infer<typeof shopProductsQuerySchema>;

export const shopProductsResponseSchema = z.object({
  products: z.array(shopProductSchema),
  nextCursor: z.string().nullable(),
});
export type ShopProductsResponse = z.infer<typeof shopProductsResponseSchema>;

/** A customer's order: the email is required, so the shop can reach them. */
export const checkoutRequestSchema = z.object({
  customer: z.object({ name: customerNameSchema, email: emailSchema }),
  lines: orderLinesSchemaWith(CHECKOUT_MAX_LINE_QUANTITY),
});
export type CheckoutRequest = z.input<typeof checkoutRequestSchema>;

/** What the customer sees of their order: no ids, SKUs, staff names or full email. */
export const customerOrderSchema = z.object({
  shop: shopSchema,
  number: z.int(),
  status: orderStatusSchema,
  customer: z.object({ name: z.string(), maskedEmail: z.string() }),
  currency: currencySchema,
  lines: z.array(
    z.object({
      name: z.string(),
      title: z.string(),
      unitPriceMinor: moneyMinorSchema,
      quantity: z.int(),
      lineTotalMinor: moneyMinorSchema,
    }),
  ),
  totalMinor: moneyMinorSchema,
  /** While awaiting payment: when the items stop being held. */
  holdUntil: z.iso.datetime().nullable(),
  /** Paying online (M3); null when the order is paid some other way. */
  payment: customerPaymentSchema.nullable(),
  createdAt: z.iso.datetime(),
});
export type CustomerOrder = z.infer<typeof customerOrderSchema>;

/**
 * The order and the private token for its page. The token is shown once: the API keeps
 * only its hash, so a lost link can't be recovered (the shop can still find the order).
 */
export const checkoutResponseSchema = z.object({
  token: z.string(),
  order: customerOrderSchema,
  /** Where to send the customer to pay; null when payments are off (pay the shop directly). */
  payment: z.object({ url: z.string() }).nullable(),
});
export type CheckoutResponse = z.infer<typeof checkoutResponseSchema>;

/**
 * The token from the customer's link (32 random bytes, base64url). Sent in a POST body,
 * not the path: paths end up in logs.
 */
export const customerOrderLookupSchema = z.object({
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'Must be the token from your order link'),
});
export type CustomerOrderLookup = z.infer<typeof customerOrderLookupSchema>;

/** "jane.doe@example.com" → "j•••@example.com": enough to recognise, not to copy. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at < 1) return '•••';
  return `${email.slice(0, 1)}•••${email.slice(at)}`;
}

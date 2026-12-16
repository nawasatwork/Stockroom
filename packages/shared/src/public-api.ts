// What the public API (/api/v1) accepts and answers (ADR 0029).
//
// Kept apart from the dashboard's shapes on purpose: other people's programs depend on
// these. Fields may be added. Nothing is removed or changes its meaning.
//
// The descriptions and examples are for customers: the API's documentation is made from
// this file (apps/api/src/modules/public-api/openapi.ts).
import { z } from 'zod';
import { emailSchema } from './auth.ts';
import {
  createProductRequestSchema,
  createVariantRequestSchema,
  productStatusSchema,
  skuSchema,
  stockAdjustmentRequestSchema,
} from './catalogue.ts';
import { currencySchema, moneyMinorSchema } from './money.ts';
import {
  customerNameSchema,
  orderLinesSchema,
  orderSourceSchema,
  orderStatusSchema,
} from './orders.ts';

const EXAMPLE = {
  shop: '6b211bc314ce2de3a1784df8',
  product: '6b211bc414ce2de3a1784dfa',
  variant: '6b211bc414ce2de3a1784dfb',
  order: '6b211bc514ce2de3a1784dfe',
  time: '2026-12-16T10:50:12.004Z',
} as const;

const id = (example: string) => z.string().meta({ examples: [example] });
const time = () => z.iso.datetime().meta({ examples: [EXAMPLE.time] });
const money = (description: string, example: number) =>
  moneyMinorSchema.meta({ description, examples: [example] });

// ---------------------------------------------------------------------------------------
// Answers

export const v1ShopSchema = z.object({
  id: id(EXAMPLE.shop),
  name: z.string().meta({ examples: ['Acme Supplies'] }),
  slug: z.string().meta({ examples: ['acme-supplies'] }),
  currency: currencySchema.meta({
    description: "Every amount in the API is in this currency's smallest unit.",
    examples: ['USD'],
  }),
  open: z.boolean().meta({ description: 'Whether the public shop page is open.' }),
});
export type V1Shop = z.infer<typeof v1ShopSchema>;

export const v1VariantSchema = z.object({
  id: id(EXAMPLE.variant),
  productId: id(EXAMPLE.product),
  sku: z.string().meta({ examples: ['HOOK-1'] }),
  title: z.string().meta({
    description: '"Red / L"; empty for a product with a single variant.',
    examples: ['Brass'],
  }),
  priceMinor: money('The price in the smallest unit: 750 is 7.50 USD.', 750),
  onHand: z.int().meta({ description: 'Physically in the shop.', examples: [10] }),
  reserved: z.int().meta({ description: "Held by orders that aren't paid yet.", examples: [2] }),
  available: z.int().meta({
    description: 'What can still be sold: onHand minus reserved.',
    examples: [8],
  }),
  archived: z.boolean().meta({ description: 'No longer sold, kept for old orders.' }),
});
export type V1Variant = z.infer<typeof v1VariantSchema>;

export const v1ProductSchema = z.object({
  id: id(EXAMPLE.product),
  name: z.string().meta({ examples: ['Coat Hook'] }),
  description: z.string().meta({ examples: ['Solid brass.'] }),
  status: productStatusSchema.meta({
    description: 'Only active products are on the public shop page.',
    examples: ['active'],
  }),
  variants: z.array(v1VariantSchema),
  images: z
    .array(
      z.object({
        id: id('6b211bc714ce2de3a1784e04'),
        url: z.string().nullable(),
      }),
    )
    .meta({
      description: 'The first is the main image. The addresses change daily: store the ids.',
      examples: [[]],
    }),
  createdAt: time(),
  updatedAt: time(),
});
export type V1Product = z.infer<typeof v1ProductSchema>;

/** The same names as in webhook messages (docs/WEBHOOKS.md), plus the customer. */
export const v1OrderSchema = z.object({
  id: id(EXAMPLE.order),
  number: z.int().meta({
    description: 'Per shop, from 1001: what staff and customers quote.',
    examples: [1001],
  }),
  source: orderSourceSchema.meta({
    description: 'Where it came from: the dashboard, the public shop page, or this API.',
    examples: ['api'],
  }),
  status: orderStatusSchema.meta({ examples: ['pending'] }),
  customer: z.object({
    name: z.string().meta({ examples: ['Grace Customer'] }),
    email: z
      .string()
      .nullable()
      .meta({ examples: ['grace@example.com'] }),
  }),
  currency: currencySchema.meta({ examples: ['USD'] }),
  totalMinor: money('In the smallest unit.', 1500),
  lines: z
    .array(
      z.object({
        variantId: id(EXAMPLE.variant),
        productId: id(EXAMPLE.product),
        sku: z.string().meta({ examples: ['HOOK-1'] }),
        name: z.string().meta({ examples: ['Coat Hook'] }),
        title: z.string().meta({ examples: ['Brass'] }),
        unitPriceMinor: moneyMinorSchema.meta({ examples: [750] }),
        quantity: z.int().meta({ examples: [2] }),
        lineTotalMinor: moneyMinorSchema.meta({ examples: [1500] }),
      }),
    )
    .meta({ description: 'As they were when the order was placed.' }),
  placedAt: time(),
  updatedAt: time(),
  holdUntil: z.iso
    .datetime()
    .nullable()
    .meta({
      description: "While pending: when the reserved stock is released if the order isn't paid.",
      examples: ['2026-12-23T10:50:12.004Z'],
    }),
});
export type V1Order = z.infer<typeof v1OrderSchema>;

/** Every list looks like this. */
export function v1ListSchema<T extends z.ZodType>(item: T) {
  return z.object({
    data: z.array(item),
    nextCursor: z
      .string()
      .nullable()
      .meta({
        description: 'Pass it back as `cursor` for the next page; null on the last page.',
        examples: [null],
      }),
  });
}

// ---------------------------------------------------------------------------------------
// Filters
//
// Strict: a mistyped filter is refused. Ignoring it would answer with everything, and the
// caller would think it was filtered.

const limitSchema = z.coerce
  .number()
  .int()
  .min(1)
  .max(100)
  .default(25)
  .meta({ description: 'How many per page.' });
const CURSOR = { description: '`nextCursor` from the page before.' };

export const v1ProductsQuerySchema = z.strictObject({
  q: z.string().trim().max(100).optional().meta({
    description: 'Words from the name (or their beginnings), or the beginning of a SKU.',
  }),
  status: productStatusSchema.optional(),
  cursor: z
    .string()
    .max(200)
    .regex(/^[A-Za-z0-9_-]+$/, 'Must be a cursor from a previous page')
    .optional()
    .meta(CURSOR),
  limit: limitSchema,
});

export const v1VariantsQuerySchema = z.strictObject({
  sku: skuSchema.meta({ description: 'The whole SKU; upper and lower case are the same.' }),
});

export const v1OrdersQuerySchema = z.strictObject({
  status: orderStatusSchema.optional(),
  cursor: z
    .string()
    .regex(/^[1-9]\d{0,14}$/, 'Must be a cursor from a previous page')
    .optional()
    .meta(CURSOR),
  limit: limitSchema,
});

// ---------------------------------------------------------------------------------------
// Bodies
//
// Strict for the same reason. The rules for each value are the dashboard's own; which
// fields there are is decided here, so a new one there doesn't appear here by accident.

const product = createProductRequestSchema.shape;
const variant = createVariantRequestSchema.shape;
const atLeastOne = (changes: Record<string, unknown>) =>
  Object.values(changes).some((value) => value !== undefined);

export const v1CreateProductSchema = z.strictObject({
  name: product.name.meta({ examples: ['Coat Hook'] }),
  description: product.description.meta({ examples: ['Solid brass.'] }),
  status: product.status.meta({ examples: ['active'] }),
  variant: z
    .strictObject({
      sku: variant.sku.meta({ description: 'Unique in the shop.', examples: ['HOOK-1'] }),
      title: variant.title.meta({ examples: ['Brass'] }),
      priceMinor: money('In the smallest unit: 750 is 7.50 USD.', 750),
      onHand: variant.onHand.meta({ description: 'Opening stock.', examples: [10] }),
    })
    .meta({ description: 'Every product has at least one. More are added in the dashboard.' }),
});

export const v1UpdateProductSchema = z
  .strictObject({
    // Not the ones above: those have defaults, and a default here would erase the text of
    // everyone who changes only the name.
    name: product.name.optional(),
    description: product.description.unwrap().optional(),
    status: product.status
      .unwrap()
      .optional()
      .meta({ examples: ['archived'] }),
  })
  .refine(atLeastOne, { error: 'Change at least one field' });

export const v1UpdateVariantSchema = z
  .strictObject({
    sku: skuSchema.optional(),
    title: variant.title.unwrap().optional(),
    priceMinor: moneyMinorSchema.optional().meta({ examples: [800] }),
  })
  .refine(atLeastOne, { error: 'Change at least one field' });

export const v1AdjustStockSchema = z.strictObject({
  delta: stockAdjustmentRequestSchema.shape.delta.meta({
    description: 'Units added (positive) or removed (negative). Not the new total.',
    examples: [24],
  }),
  note: stockAdjustmentRequestSchema.shape.note.meta({
    description: 'Why. The stock history shows it.',
    examples: ['Delivery 4711'],
  }),
});

export const v1CreateOrderSchema = z.strictObject({
  customer: z.strictObject({
    name: customerNameSchema.meta({ examples: ['Grace Customer'] }),
    email: emailSchema.optional().meta({
      description: 'An email address. With one, the customer hears about the order by email.',
      examples: ['grace@example.com'],
    }),
  }),
  lines: orderLinesSchema.meta({
    description: 'At most 20, each variant once. Prices are the current ones of the shop.',
    examples: [[{ variantId: EXAMPLE.variant, quantity: 2 }]],
  }),
});

export const v1OrderStepSchema = z.strictObject({
  reason: z
    .string()
    .trim()
    .max(200)
    .default('')
    .meta({ description: "The order's history shows it.", examples: ['Parcel 00340434'] }),
});

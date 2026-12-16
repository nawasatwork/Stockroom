// Orders: placing them with stock reservations (ADR 0016) and one state machine for their
// status (ADR 0017). The transition table is here so the dashboard shows only the buttons
// the API will accept.
import { z } from 'zod';
import { emailSchema } from './auth.ts';
import { currencySchema, moneyMinorSchema } from './money.ts';
import type { Role } from './orgs.ts';
import { orderPaymentSchema } from './payments.ts';

export const orderStatusSchema = z.enum(['pending', 'paid', 'fulfilled', 'cancelled', 'refunded']);
export type OrderStatus = z.infer<typeof orderStatusSchema>;

/** `staff`: entered in the dashboard. `checkout`: the public shop. `api`: another program. */
export const orderSourceSchema = z.enum(['staff', 'checkout', 'api']);
export type OrderSource = z.infer<typeof orderSourceSchema>;

/** Who may make a transition: every member, or only owners and admins. */
export type TransitionRole = 'member' | 'manager';

/**
 * Every allowed status change (ADR 0017). Anything not listed is `INVALID_TRANSITION`;
 * `cancelled` and `refunded` are final. M3 adds Stripe as another actor on these same
 * transitions.
 */
export const ORDER_TRANSITIONS = [
  { from: 'pending', to: 'paid', who: 'member' },
  { from: 'pending', to: 'cancelled', who: 'manager' },
  { from: 'paid', to: 'fulfilled', who: 'member' },
  { from: 'paid', to: 'refunded', who: 'manager' },
  { from: 'fulfilled', to: 'refunded', who: 'manager' },
] as const satisfies readonly { from: OrderStatus; to: OrderStatus; who: TransitionRole }[];

export function findTransition(from: OrderStatus, to: OrderStatus) {
  return ORDER_TRANSITIONS.find((t) => t.from === from && t.to === to);
}

export function roleMayTransition(role: Role, who: TransitionRole): boolean {
  return who === 'member' || role === 'owner' || role === 'admin';
}

/** The statuses `role` can move an order to from `from`: the dashboard's buttons. */
export function allowedTransitions(from: OrderStatus, role: Role): OrderStatus[] {
  return ORDER_TRANSITIONS.filter((t) => t.from === from && roleMayTransition(role, t.who)).map(
    (t) => t.to,
  );
}

/** How long a pending order holds its stock before it is released (ADR 0016). */
export const HOLD_MINUTES: Record<OrderSource, number> = {
  /**
   * The 30-minute payment window plus 10 minutes, so a payment confirmed at the last moment
   * still finds its order (ADR 0021).
   */
  checkout: 40,
  /** Seven days: time for a bank transfer or a customer to come in and pay. */
  staff: 7 * 24 * 60,
  api: 7 * 24 * 60,
};

export const MAX_ORDER_LINES = 20;
/** Per line. The public checkout is capped lower (CHECKOUT_MAX_LINE_QUANTITY). */
export const MAX_LINE_QUANTITY = 1000;

const objectIdSchema = (what: string) => z.string().regex(/^[0-9a-f]{24}$/, `Must be ${what}`);

/** An order's lines, each with at most `maxQuantity` units. */
export function orderLinesSchemaWith(maxQuantity: number) {
  return z
    .array(
      z.object({
        variantId: objectIdSchema('a variant id'),
        quantity: z.int().min(1).max(maxQuantity),
      }),
    )
    .min(1, { error: 'Add at least one item' })
    .max(MAX_ORDER_LINES)
    .refine((lines) => new Set(lines.map((l) => l.variantId)).size === lines.length, {
      error: 'Each variant can appear once; change its quantity instead',
    });
}

export const orderLinesSchema = orderLinesSchemaWith(MAX_LINE_QUANTITY);
export type OrderLineRequest = z.infer<typeof orderLinesSchema>[number];

export const customerNameSchema = z.string().trim().min(1).max(100);

/**
 * A staff order. The email is optional: a phone order may not have one. The public
 * checkout (PR 8) requires it.
 */
export const createOrderRequestSchema = z.object({
  customer: z.object({
    name: customerNameSchema,
    email: emailSchema.optional(),
  }),
  lines: orderLinesSchema,
});
export type CreateOrderRequest = z.input<typeof createOrderRequestSchema>;

export const orderTransitionRequestSchema = z.object({
  to: orderStatusSchema,
  /** Why: "customer changed their mind", "paid by bank transfer". */
  reason: z.string().trim().max(200).default(''),
});
export type OrderTransitionRequest = z.input<typeof orderTransitionRequestSchema>;

export const orderLineSchema = z.object({
  variantId: z.string(),
  productId: z.string(),
  /** A snapshot taken when the order was placed: later catalogue edits don't change it. */
  sku: z.string(),
  name: z.string(),
  /** The variant's title ("Red / L"), empty for a single-variant product. */
  title: z.string(),
  unitPriceMinor: moneyMinorSchema,
  quantity: z.int(),
  lineTotalMinor: moneyMinorSchema,
});
export type OrderLine = z.infer<typeof orderLineSchema>;

export const orderHistoryEntrySchema = z.object({
  /** Null for the first entry, when the order was placed. */
  from: orderStatusSchema.nullable(),
  to: orderStatusSchema,
  at: z.iso.datetime(),
  /** Null for the system (an expired hold) and for public checkouts. */
  actor: z.object({ id: z.string(), name: z.string() }).nullable(),
  reason: z.string(),
});
export type OrderHistoryEntry = z.infer<typeof orderHistoryEntrySchema>;

export const orderSchema = z.object({
  id: z.string(),
  /** Per shop, from 1001: what staff and customers quote. */
  number: z.int(),
  source: orderSourceSchema,
  status: orderStatusSchema,
  customer: z.object({ name: z.string(), email: z.string().nullable() }),
  currency: currencySchema,
  lines: z.array(orderLineSchema),
  totalMinor: moneyMinorSchema,
  /** While pending: when the reserved stock is released if the order isn't paid. */
  holdUntil: z.iso.datetime().nullable(),
  /** Checkout orders paid online (M3); null for staff orders and while payments are off. */
  payment: orderPaymentSchema.nullable(),
  history: z.array(orderHistoryEntrySchema),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type Order = z.infer<typeof orderSchema>;

/** A row of the order list: enough to find an order, without its lines and history. */
export const orderSummarySchema = orderSchema
  .pick({
    id: true,
    number: true,
    source: true,
    status: true,
    customer: true,
    currency: true,
    totalMinor: true,
    holdUntil: true,
    createdAt: true,
  })
  .extend({
    /** Units across all lines. */
    itemCount: z.int(),
  });
export type OrderSummary = z.infer<typeof orderSummarySchema>;

/**
 * Newest first (by order number). `q` is an order number ("1042" or "#1042") or the start
 * of a customer's email. Pass `nextCursor` back as `before`; null on the last page.
 */
export const ordersQuerySchema = z.object({
  status: orderStatusSchema.optional(),
  q: z.string().trim().max(100).optional(),
  before: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type OrdersQuery = z.infer<typeof ordersQuerySchema>;

export const ordersResponseSchema = z.object({
  orders: z.array(orderSummarySchema),
  nextCursor: z.int().nullable(),
});
export type OrdersResponse = z.infer<typeof ordersResponseSchema>;

/** "1042" or "#1042": an order number to look up; null when `q` is something else. */
export function orderNumberQuery(q: string): number | null {
  const match = /^#?(\d{1,15})$/.exec(q.trim());
  return match?.[1] === undefined ? null : Number(match[1]);
}

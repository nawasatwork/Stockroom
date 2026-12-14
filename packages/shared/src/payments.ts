// Online payment for checkout orders (M3 design note, ADRs 0019 to 0021). What the API and
// the dashboard agree on: which provider is on, the money state of an order, and the
// timing rules.
import { z } from 'zod';
import { currencySchema, type Currency } from './money.ts';

/** `stripe`: Stripe Checkout in test mode. `simulated`: the always-on demo (ADR 0019). */
export const paymentProviderNameSchema = z.enum(['stripe', 'simulated']);
export type PaymentProviderName = z.infer<typeof paymentProviderNameSchema>;

/**
 * An order's money state, next to its status (ADR 0021):
 * - `open`: the payment page is waiting for the customer.
 * - `paid`: the provider confirmed the payment.
 * - `expired`: the payment window closed (or the order was cancelled) unpaid.
 * - `late_refunded`: paid after the order was cancelled, so refunded automatically.
 * - `refund_pending`: staff asked for a refund; the provider hasn't confirmed it yet.
 * - `refunded`: the provider confirmed it; the order is refunded.
 * - `refund_failed`: the provider refused or failed it; the order stays paid, and staff
 *   can try again.
 */
export const paymentStatusSchema = z.enum([
  'open',
  'paid',
  'expired',
  'late_refunded',
  'refund_pending',
  'refunded',
  'refund_failed',
]);
export type PaymentStatus = z.infer<typeof paymentStatusSchema>;

/** How long the provider's payment page stays open: Stripe Checkout's shortest session. */
export const PAYMENT_WINDOW_MINUTES = 30;

/**
 * Stripe's minimum charge per currency (docs.stripe.com/currencies, checked 2026-12-13), in
 * minor units. A first check only: PKR and KWD aren't in Stripe's table, and the real
 * minimum depends on the account's settlement currency, so the provider has the last word.
 */
export const MINIMUM_CHARGE_MINOR: Partial<Record<Currency, number>> = {
  USD: 50,
  EUR: 50,
  GBP: 30,
  INR: 50,
  AED: 200,
  SGD: 50,
  AUD: 50,
  CAD: 50,
  JPY: 50,
};

/** True when `amountMinor` is below the known minimum charge for `currency`. */
export function belowMinimumCharge(currency: Currency, amountMinor: number): boolean {
  const minimum = MINIMUM_CHARGE_MINOR[currency];
  return minimum !== undefined && amountMinor < minimum;
}

/** What staff see of an order's payment, ids included for looking it up at the provider. */
export const orderPaymentSchema = z.object({
  provider: paymentProviderNameSchema,
  status: paymentStatusSchema,
  sessionId: z.string(),
  paymentId: z.string().nullable(),
  refundId: z.string().nullable(),
});
export type OrderPayment = z.infer<typeof orderPaymentSchema>;

/** What the customer sees: the state, and the payment page while it is open. No ids. */
export const customerPaymentSchema = z.object({
  provider: paymentProviderNameSchema,
  status: paymentStatusSchema,
  /** The provider's payment page, while `open`. */
  url: z.string().nullable(),
});
export type CustomerPayment = z.infer<typeof customerPaymentSchema>;

/** The simulated provider's payment page (ADR 0019): what the demo page shows. */
export const simulatedSessionSchema = z.object({
  shop: z.object({ name: z.string(), slug: z.string() }),
  status: z.enum(['open', 'complete', 'expired']),
  currency: currencySchema,
  amountMinor: z.int(),
  lines: z.array(z.object({ name: z.string(), quantity: z.int(), amountMinor: z.int() })),
  expiresAt: z.iso.datetime(),
  /** Where the page sends the customer afterwards (the shop's return page). */
  returnUrl: z.string(),
});
export type SimulatedSession = z.infer<typeof simulatedSessionSchema>;

/** What the demo page's buttons do. `decline` leaves the session open, like a declined card. */
export const simulatedActionSchema = z.enum(['pay', 'decline', 'cancel']);
export type SimulatedAction = z.infer<typeof simulatedActionSchema>;

export const simulatedActionResponseSchema = z.object({
  outcome: z.enum(['paid', 'declined', 'cancelled']),
  session: simulatedSessionSchema,
});
export type SimulatedActionResponse = z.infer<typeof simulatedActionResponseSchema>;

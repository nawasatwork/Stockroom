// Helpers for paying online (M3): what staff may do with an order paid online, how its money
// state reads, and the checkout token kept for the return from the payment page.
import {
  allowedTransitions,
  type Order,
  type OrderStatus,
  type PaymentStatus,
  type Role,
} from '@stockroom/shared';

/** How an order's money state reads in the dashboard. */
export const PAYMENT_STATUS_LABELS: Record<PaymentStatus, string> = {
  open: 'Payment page open',
  paid: 'Paid online',
  expired: 'Payment window closed',
  late_refunded: 'Paid late, refunded automatically',
  refund_pending: 'Refund on its way',
  refunded: 'Refunded',
  refund_failed: 'Refund failed',
};

/**
 * The status changes to offer for an order. One paid online can't be marked paid by hand
 * (its payment does that), and while a refund is on its way there is nothing to click.
 */
export function orderActions(order: Pick<Order, 'status' | 'payment'>, role: Role): OrderStatus[] {
  const next = allowedTransitions(order.status, role);
  const payment = order.payment;
  if (payment === null) return next;
  return next.filter(
    (to) => to !== 'paid' && !(to === 'refunded' && payment.status === 'refund_pending'),
  );
}

/** The refund button's label: a first refund, or a retry after one failed. */
export function refundAction(order: Pick<Order, 'payment'>): string {
  if (order.payment === null) return 'Refund order';
  return order.payment.status === 'refund_failed' ? 'Retry refund' : 'Refund payment';
}

// ---------------------------------------------------------------------------------------
// The checkout token, across the trip to the payment page
//
// The provider sends the customer back to /shop/:slug/order/return, which carries no secret
// (the token must not reach the provider's logs). So the cart keeps the private token in
// this browser before leaving, and the return page reads it back (M3 design note).

const KEY_PREFIX = 'stockroom:checkout:';

/** Kept for a day: long enough to come back from a payment page, short enough to go away. */
const KEEP_MS = 24 * 60 * 60 * 1000;

export function rememberCheckout(
  slug: string,
  token: string,
  storage: Storage = localStorage,
  now = Date.now(),
): void {
  try {
    storage.setItem(KEY_PREFIX + slug, JSON.stringify({ token, at: now }));
  } catch {
    // Storage full or blocked: the return page then explains how to find the order.
  }
}

/** The token of this browser's latest checkout in the shop, if it is recent. */
export function rememberedCheckout(
  slug: string,
  storage: Storage = localStorage,
  now = Date.now(),
): string | null {
  try {
    const raw = storage.getItem(KEY_PREFIX + slug);
    if (raw === null) return null;
    const saved = JSON.parse(raw) as { token?: unknown; at?: unknown };
    if (typeof saved.token !== 'string' || typeof saved.at !== 'number') return null;
    if (now - saved.at > KEEP_MS) {
      storage.removeItem(KEY_PREFIX + slug);
      return null;
    }
    return saved.token;
  } catch {
    return null;
  }
}

/**
 * Where the payment page sends the customer back to, as a path in this app. The provider
 * knows only the full URL; following it within the app keeps the page from reloading.
 * Null for anything not in this app (never navigate somewhere a stored value says).
 */
export function appPath(url: string, origin: string = window.location.origin): string | null {
  try {
    const parsed = new URL(url, origin);
    return parsed.origin === origin ? `${parsed.pathname}${parsed.search}` : null;
  } catch {
    return null;
  }
}

/** "29:41" left until the payment page closes; "0:00" after. */
export function timeLeft(expiresAt: string, now = Date.now()): string {
  const seconds = Math.max(0, Math.floor((new Date(expiresAt).getTime() - now) / 1000));
  return `${String(Math.floor(seconds / 60))}:${String(seconds % 60).padStart(2, '0')}`;
}

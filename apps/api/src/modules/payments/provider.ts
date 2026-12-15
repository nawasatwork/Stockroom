// The payment provider interface (ADR 0019). Order processing only knows this interface and
// the provider-neutral PaymentEvent; Stripe and the simulated provider implement
// it. Every call that creates something takes an idempotency key: repeating the call with
// the same key returns the first result instead of creating a second one.
import type { Currency, PaymentProviderName } from '@stockroom/shared';

export interface CheckoutLine {
  /** What the customer sees on the payment page: "Mug (Red / L)". */
  name: string;
  unitAmountMinor: number;
  quantity: number;
}

export interface CheckoutInput {
  orgId: string;
  orderId: string;
  orderNumber: number;
  /** For the simulated provider's page URL; Stripe doesn't need it. */
  shopSlug: string;
  currency: Currency;
  lines: CheckoutLine[];
  customerEmail: string | null;
  /** When the payment page stops accepting payment (ADR 0021: 30 minutes). */
  expiresAt: Date;
  /** Where the customer goes afterwards, paid or not. Carries no secret. */
  returnUrl: string;
  idempotencyKey: string;
}

/** A checkout session as the provider sees it now. */
export interface CheckoutSession {
  id: string;
  status: 'open' | 'complete' | 'expired';
  /** True once the money is confirmed (Stripe: payment_status "paid"). */
  paid: boolean;
  /** The payment to refund (Stripe: the PaymentIntent); null until paid. */
  paymentId: string | null;
  /** The payment page; null once the session is no longer open. */
  url: string | null;
  expiresAt: Date;
  amountMinor: number;
  currency: Currency;
  /** What we attached when creating it; signed by the provider, so it can be trusted. */
  metadata: { orgId: string | null; orderId: string | null };
}

export interface RefundInput {
  orgId: string;
  orderId: string;
  paymentId: string;
  amountMinor: number;
  idempotencyKey: string;
}

export interface Refund {
  id: string;
  /** Only `succeeded` is final money back; `failed` and `canceled` mean none went back. */
  status: 'pending' | 'succeeded' | 'failed' | 'canceled' | 'requires_action';
  amountMinor: number;
  paymentId: string;
  /** What we attached when asking for it; null for a refund made outside Stockroom. */
  metadata: { orgId: string | null; orderId: string | null };
}

/** Identifies a session within a shop. Stripe ignores `orgId`; the simulated provider needs it. */
export interface SessionRef {
  orgId: string;
  sessionId: string;
}

/** Identifies a refund within a shop, like SessionRef. */
export interface RefundRef {
  orgId: string;
  refundId: string;
}

export interface PaymentProvider {
  readonly name: PaymentProviderName;
  createCheckout(input: CheckoutInput): Promise<CheckoutSession>;
  getCheckout(ref: SessionRef): Promise<CheckoutSession>;
  /** Closes an open session so it can't be paid; returns it as it ends up (maybe complete). */
  expireCheckout(ref: SessionRef): Promise<CheckoutSession>;
  /** Refunds a payment; the same key returns the first refund instead of a second one. */
  refund(input: RefundInput): Promise<Refund>;
  getRefund(ref: RefundRef): Promise<Refund>;
}

/**
 * A provider event, reduced to what processing needs (ADR 0020). Its payload is not trusted
 * for state: processing fetches the object it names and decides from that.
 */
export interface PaymentEvent {
  /** The provider's event id: the key for processing it once. */
  id: string;
  type: 'checkout.completed' | 'checkout.expired' | 'refund.updated' | 'other';
  /** The provider's own name for it ("checkout.session.completed"), for the record. */
  providerType: string;
  /** The session, or for `refund.updated` the refund, the event is about. */
  objectId: string | null;
  /** From the object's metadata; null when the event isn't one of ours. */
  orgId: string | null;
}

/**
 * A provider call that failed. `rejected`: the provider said no to this request (an
 * unsupported currency, an amount below its minimum). `unavailable`: it couldn't be reached
 * or failed on its side; trying again later may work.
 */
export class PaymentProviderError extends Error {
  readonly kind: 'rejected' | 'unavailable';

  constructor(kind: 'rejected' | 'unavailable', message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'PaymentProviderError';
    this.kind = kind;
  }
}

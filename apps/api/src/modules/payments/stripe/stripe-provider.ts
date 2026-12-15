// Stripe Checkout behind the PaymentProvider interface (ADR 0019), in test mode only.
//
// This file is the only one that knows Stripe's shapes: sessions, refunds and events are
// translated here into the provider-neutral types, and Stripe's errors into
// PaymentProviderError, so order processing never changes with the provider.
//
// API version: the SDK pins the one it was built for (stripe@23: 2026-11-18.endive), so an
// account default changed in Stripe's dashboard can't change the shapes under us.
import { currencySchema } from '@stockroom/shared';
import Stripe from 'stripe';
import {
  PaymentProviderError,
  type CheckoutInput,
  type CheckoutSession,
  type PaymentEvent,
  type PaymentProvider,
  type Refund,
  type RefundInput,
} from '../provider.ts';

export interface StripeProvider extends PaymentProvider {
  readonly name: 'stripe';
  /**
   * Verifies a webhook against the raw request bytes and its Stripe-Signature header
   * (ADR 0020), then reduces it to a PaymentEvent. Throws WebhookSignatureError when the
   * signature is missing, wrong or older than 5 minutes.
   */
  parseWebhook(rawBody: Buffer, signature: string | undefined): PaymentEvent;
}

export interface StripeProviderOptions {
  secretKey: string;
  webhookSecret: string;
  /** Tests pass a stub (Stripe.createFetchHttpClient with a fake fetch). */
  httpClient?: Stripe.HttpClient;
  /** Retries of failed requests (connection errors, 409, 5xx), with the same idempotency key. */
  maxNetworkRetries?: number;
}

/** A webhook whose signature doesn't check out: answered 400, never processed. */
export class WebhookSignatureError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'WebhookSignatureError';
  }
}

/**
 * Stripe counts a session's 30 minutes from when it receives the request, and refuses
 * anything shorter. A minute of slack keeps a slow request from being refused; the session
 * still closes well before the order's 40-minute hold (ADR 0021).
 *
 * Added to the input's time, never computed from "now": a retry with the same idempotency
 * key must send exactly the same parameters, or Stripe refuses it (found by stripe:smoke).
 */
const EXPIRY_SLACK_MS = 60_000;

export function createStripeProvider({
  secretKey,
  webhookSecret,
  httpClient,
  maxNetworkRetries = 2,
}: StripeProviderOptions): StripeProvider {
  const stripe = new Stripe(secretKey, {
    maxNetworkRetries,
    timeout: 10_000,
    appInfo: { name: 'Stockroom' },
    ...(httpClient === undefined ? {} : { httpClient }),
  });

  return {
    name: 'stripe',

    createCheckout: (input: CheckoutInput) =>
      call(async () => {
        const expiresAt = input.expiresAt.getTime() + EXPIRY_SLACK_MS;
        const metadata = { orgId: input.orgId, orderId: input.orderId };
        const session = await stripe.checkout.sessions.create(
          {
            mode: 'payment',
            // Cards only: they succeed or fail while the customer is on the page. Bank
            // debits settle days later, after the order's hold (ADR 0021). (This API
            // version filters the methods Stripe offers; `payment_method_types` is gone.)
            allowed_payment_method_types: ['card'],
            // In the shop's currency only (ADR 0015). Otherwise Stripe may offer a visitor
            // their local currency (seen in the sandbox: a USD order shown in PKR), and the
            // amount and currency paid would no longer be the order's. The account default
            // decides when left out, so it is set here.
            adaptive_pricing: { enabled: false },
            line_items: input.lines.map((line) => ({
              quantity: line.quantity,
              price_data: {
                currency: input.currency.toLowerCase(),
                unit_amount: line.unitAmountMinor,
                product_data: { name: line.name },
              },
            })),
            ...(input.customerEmail === null ? {} : { customer_email: input.customerEmail }),
            expires_at: Math.ceil(expiresAt / 1000),
            // The return page carries no secret (design note): paid or not, it is the same.
            success_url: input.returnUrl,
            cancel_url: input.returnUrl,
            client_reference_id: input.orderId,
            // Signed by Stripe in every event and fetch: how an event finds its shop.
            metadata: { ...metadata, orderNumber: String(input.orderNumber) },
            payment_intent_data: { metadata },
          },
          { idempotencyKey: input.idempotencyKey },
        );
        return toSession(session);
      }),

    getCheckout: ({ sessionId }) =>
      call(async () => toSession(await stripe.checkout.sessions.retrieve(sessionId))),

    expireCheckout: ({ sessionId }) =>
      call(async () => {
        try {
          return toSession(await stripe.checkout.sessions.expire(sessionId));
        } catch (error) {
          // Only an open session can be expired. Already complete (paid meanwhile) or
          // expired: report it as it is, and let the caller decide.
          if (error instanceof Stripe.errors.StripeInvalidRequestError) {
            return toSession(await stripe.checkout.sessions.retrieve(sessionId));
          }
          throw error;
        }
      }),

    refund: (input: RefundInput) =>
      call(async () => {
        const refund = await stripe.refunds.create(
          {
            payment_intent: input.paymentId,
            amount: input.amountMinor,
            metadata: { orgId: input.orgId, orderId: input.orderId },
          },
          { idempotencyKey: input.idempotencyKey },
        );
        return toRefund(refund);
      }),

    getRefund: ({ refundId }) =>
      call(async () => toRefund(await stripe.refunds.retrieve(refundId))),

    parseWebhook(rawBody, signature) {
      if (signature === undefined || signature === '') {
        throw new WebhookSignatureError('No Stripe-Signature header');
      }
      let event: Stripe.Event;
      try {
        // Default tolerance: 5 minutes, so a captured request can't be replayed later.
        event = stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
      } catch (error) {
        throw new WebhookSignatureError('Stripe-Signature does not match', { cause: error });
      }
      return toPaymentEvent(event);
    },
  };
}

/** Runs a Stripe call, turning its errors into PaymentProviderError (provider.ts). */
async function call<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof PaymentProviderError) throw error;
    if (
      // Stripe said no to this request: unknown session, bad parameter, unsupported
      // currency or amount, a reused idempotency key with different parameters.
      error instanceof Stripe.errors.StripeInvalidRequestError ||
      error instanceof Stripe.errors.StripeCardError ||
      error instanceof Stripe.errors.StripeIdempotencyError
    ) {
      throw new PaymentProviderError('rejected', error.message, { cause: error });
    }
    // Connection problems, Stripe's 5xx and rate limits, and our own key being wrong or
    // lacking permission: none is the customer's fault, and a later retry may work.
    throw new PaymentProviderError(
      'unavailable',
      error instanceof Error ? error.message : 'Stripe request failed',
      { cause: error },
    );
  }
}

function toSession(session: Stripe.Checkout.Session): CheckoutSession {
  const currency = currencySchema.safeParse(session.currency?.toUpperCase());
  if (!currency.success) {
    throw new PaymentProviderError('rejected', 'Session in a currency this shop does not use');
  }
  const intent = session.payment_intent;
  return {
    id: session.id,
    status: sessionStatus(session.status),
    paid: session.payment_status === 'paid',
    paymentId: typeof intent === 'string' ? intent : (intent?.id ?? null),
    url: session.status === 'open' ? session.url : null,
    expiresAt: new Date(session.expires_at * 1000),
    amountMinor: session.amount_total ?? 0,
    currency: currency.data,
    metadata: {
      orgId: session.metadata?.orgId ?? null,
      orderId: session.metadata?.orderId ?? null,
    },
  };
}

/**
 * Stripe's three statuses; anything new it adds later counts as `open`: still in progress,
 * neither paid nor closed, so processing changes nothing on it.
 */
function sessionStatus(status: Stripe.Checkout.Session['status']): CheckoutSession['status'] {
  if (status === 'complete') return 'complete';
  if (status === 'expired') return 'expired';
  return 'open';
}

function toRefund(refund: Stripe.Refund): Refund {
  const status = refund.status;
  const intent = refund.payment_intent;
  return {
    id: refund.id,
    status:
      status === 'succeeded' ||
      status === 'failed' ||
      status === 'canceled' ||
      status === 'requires_action'
        ? status
        : 'pending',
    amountMinor: refund.amount,
    paymentId: typeof intent === 'string' ? intent : (intent?.id ?? ''),
    metadata: {
      orgId: refund.metadata?.orgId ?? null,
      orderId: refund.metadata?.orderId ?? null,
    },
  };
}

/** The events we subscribe to (DEPLOYMENT.md), and what each one is about. */
const EVENTS: Partial<Record<string, PaymentEvent['type']>> = {
  'checkout.session.completed': 'checkout.completed',
  // A delayed method completes the session unpaid; the session decides either way.
  'checkout.session.async_payment_succeeded': 'checkout.completed',
  'checkout.session.async_payment_failed': 'checkout.completed',
  'checkout.session.expired': 'checkout.expired',
  // The refund is fetched again, so all three lead to the same reconciliation. Refunds made
  // in Stripe's dashboard carry none of our metadata and are not ours (design note).
  'refund.created': 'refund.updated',
  'refund.updated': 'refund.updated',
  'refund.failed': 'refund.updated',
};

/**
 * Only what processing needs. The payload's state is deliberately not passed on: the
 * session or refund is fetched again (ADR 0020). The shop comes from our metadata on it.
 */
function toPaymentEvent(event: Stripe.Event): PaymentEvent {
  const object = event.data.object as { id?: unknown; metadata?: unknown };
  const metadata = (object.metadata ?? {}) as Record<string, unknown>;
  const orgId = typeof metadata.orgId === 'string' ? metadata.orgId : null;
  const type = EVENTS[event.type] ?? 'other';
  return {
    id: event.id,
    type,
    providerType: event.type,
    objectId: typeof object.id === 'string' ? object.id : null,
    orgId,
  };
}

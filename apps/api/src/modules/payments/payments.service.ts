// Online payment for checkout orders (M3 design note; ADRs 0019 to 0021).
//
// Two jobs:
// 1. openCheckout: after the checkout placed the order (and reserved its stock), open the
//    provider's payment page for it. If that fails, the order is cancelled at once.
// 2. processPaymentEvent: what a provider event means for the order, applied exactly once
//    however often and in whatever order events arrive (ADR 0020):
//    - the event is only a notification: the session it names is fetched, and the decision
//      is made from its current state;
//    - the event's record and the order change commit in one transaction, and the record's
//      unique index turns a second delivery into a no-op.
import {
  ErrorCode,
  PAYMENT_WINDOW_MINUTES,
  belowMinimumCharge,
  formatMoney,
  MINIMUM_CHARGE_MINOR,
  type Order,
} from '@stockroom/shared';
import { mongo, Types, type ClientSession } from 'mongoose';
import type { Logger } from 'pino';
import type { PaymentsSetting } from '../../config/env.ts';
import { AppError } from '../../lib/errors.ts';
import { getRequestContext } from '../../lib/request-context.ts';
import { withTenant } from '../../lib/tenant-context.ts';
import { AuditAction } from '../audit/audit.model.ts';
import { audit } from '../audit/audit.service.ts';
import { OrderModel } from '../orders/order.model.ts';
import { applyTransition } from '../orders/orders.service.ts';
import { inTransaction } from '../orgs/orgs.service.ts';
import type { OrganisationDocument } from '../orgs/organisation.model.ts';
import { PaymentEventModel, type PaymentEventResult } from './payment-event.model.ts';
import {
  PaymentProviderError,
  type CheckoutSession,
  type PaymentEvent,
  type PaymentProvider,
  type Refund,
} from './provider.ts';
import { attachRefund, settleRefund } from './refunds.service.ts';
import { createSimulatedProvider } from './simulated/simulated-provider.ts';
import { createStripeProvider } from './stripe/stripe-provider.ts';

// ---------------------------------------------------------------------------------------
// The provider, from the setting

/**
 * The provider for PAYMENTS_PROVIDER, or null (payments off), with a log line saying why
 * it is off. Like storage and the schedule: a bad setting turns off only payments.
 */
export function paymentsFromSetting(
  setting: PaymentsSetting,
  { appOrigin, logger }: { appOrigin: string; logger: Pick<Logger, 'info' | 'error'> },
): PaymentProvider | null {
  switch (setting.status) {
    case 'on':
      logger.info({ provider: setting.provider }, 'Online payments are on');
      return setting.provider === 'stripe'
        ? createStripeProvider({
            secretKey: setting.secretKey,
            webhookSecret: setting.webhookSecret,
          })
        : createSimulatedProvider({ appOrigin });
    case 'off':
      logger.info('PAYMENTS_PROVIDER not set: online payments are off');
      return null;
    case 'misconfigured':
      logger.error(
        { problems: setting.problems },
        'PAYMENTS_PROVIDER is invalid: online payments are off until it is fixed',
      );
      return null;
  }
}

// ---------------------------------------------------------------------------------------
// Opening the payment page

export interface OpenCheckoutInput {
  org: OrganisationDocument;
  /** The order the checkout just placed (pending, stock reserved). */
  order: Order;
  provider: PaymentProvider;
  /** The dashboard's origin, for the return page. */
  appOrigin: string;
  now?: Date;
}

/**
 * Opens the provider's payment page for a just-placed checkout order and stores the session
 * on the order. On failure the order is cancelled and its stock released before the error
 * goes to the customer: no order is left waiting for a payment that can't happen.
 */
export async function openCheckout({
  org,
  order,
  provider,
  appOrigin,
  now = new Date(),
}: OpenCheckoutInput): Promise<{ url: string }> {
  const orderId = new Types.ObjectId(order.id);

  if (belowMinimumCharge(order.currency, order.totalMinor)) {
    await cancelUnpayable(org._id, orderId, 'Below the minimum online payment', now);
    const minimum = MINIMUM_CHARGE_MINOR[order.currency] ?? 0;
    throw new AppError(422, ErrorCode.AMOUNT_BELOW_MINIMUM, 'Amount too small to pay online', {
      detail: `Online payment needs an order of at least ${formatMoney(minimum, order.currency, 'en')}. Nothing was charged and the items were released.`,
    });
  }

  let session: CheckoutSession;
  try {
    session = await provider.createCheckout({
      orgId: org._id.toString(),
      orderId: order.id,
      orderNumber: order.number,
      shopSlug: org.slug,
      currency: order.currency,
      lines: order.lines.map((line) => ({
        name: line.title === '' ? line.name : `${line.name} (${line.title})`,
        unitAmountMinor: line.unitPriceMinor,
        quantity: line.quantity,
      })),
      customerEmail: order.customer.email,
      expiresAt: new Date(now.getTime() + PAYMENT_WINDOW_MINUTES * 60_000),
      returnUrl: `${appOrigin}/shop/${encodeURIComponent(org.slug)}/order/return`,
      // Retrying this order's checkout returns the same session, never a second one.
      idempotencyKey: `checkout:${order.id}`,
    });
  } catch (error) {
    await cancelUnpayable(org._id, orderId, 'Payment unavailable', now);
    const rejected = error instanceof PaymentProviderError && error.kind === 'rejected';
    throw new AppError(502, ErrorCode.PAYMENT_PROVIDER_ERROR, 'Payment provider error', {
      detail: rejected
        ? 'The payment provider refused this order (its currency or amount). Nothing was charged and the items were released.'
        : 'Online payment is unavailable right now. Nothing was charged and the items were released; please try again shortly.',
      cause: error,
    });
  }
  if (session.url === null) throw new Error('A new checkout session has no payment page');

  await OrderModel.updateOne(
    { orgId: org._id, _id: orderId, status: 'pending', payment: null },
    {
      $set: {
        payment: {
          provider: provider.name,
          sessionId: session.id,
          status: 'open',
          url: session.url,
          expiresAt: session.expiresAt,
          paymentId: null,
          refundId: null,
        },
      },
    },
  );
  return { url: session.url };
}

/** Cancels a checkout order that can't be paid online; its stock comes back. */
async function cancelUnpayable(
  orgId: Types.ObjectId,
  orderId: Types.ObjectId,
  reason: string,
  now: Date,
): Promise<void> {
  await applyTransition(orgId, orderId, 'pending', 'cancelled', {
    actorUserId: null,
    reason,
    expired: false,
    now,
  });
}

// ---------------------------------------------------------------------------------------
// Processing events

/** `duplicate`: already processed. `not_ours`: no shop in the event (not from Stockroom). */
export type ProcessResult = PaymentEventResult | 'duplicate' | 'not_ours';

/** Rounds of "decide, then apply" when the order changes between the two (see below). */
const MAX_ATTEMPTS = 3;

/**
 * Applies one provider event exactly once (ADR 0020). Safe to call with the same event any
 * number of times, concurrently, and in any order relative to the session's other events.
 * Throws only for our own failures (the provider should retry); returns otherwise.
 */
export async function processPaymentEvent(
  provider: PaymentProvider,
  event: PaymentEvent,
  now = new Date(),
): Promise<ProcessResult> {
  const log = getRequestContext()?.log;
  if (event.orgId === null || !Types.ObjectId.isValid(event.orgId)) {
    log?.info(
      { payment: { eventId: event.id, type: event.providerType } },
      'Payment event not ours',
    );
    return 'not_ours';
  }
  const orgId = new Types.ObjectId(event.orgId);
  return withTenant(orgId, async () => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const result = await processOnce(provider, orgId, event, now);
        log?.info(
          { payment: { eventId: event.id, type: event.providerType, result } },
          'Payment event processed',
        );
        return result;
      } catch (error) {
        // Another delivery of this event committed first.
        if (isDuplicateKey(error)) return 'duplicate';
        // The order changed between deciding and applying (an expiry released it, staff
        // cancelled it). Nothing was recorded, so decide again from the new state.
        if (attempt < MAX_ATTEMPTS && isInvalidTransition(error)) continue;
        throw error;
      }
    }
  });
}

async function processOnce(
  provider: PaymentProvider,
  orgId: Types.ObjectId,
  event: PaymentEvent,
  now: Date,
): Promise<ProcessResult> {
  const already = await PaymentEventModel.exists({
    orgId,
    provider: provider.name,
    eventId: event.id,
  });
  if (already !== null) return 'duplicate';

  /** Records the event, inside the order change's transaction when there is one. */
  const record = async (result: PaymentEventResult, session?: ClientSession) => {
    await PaymentEventModel.create(
      [
        {
          orgId,
          provider: provider.name,
          eventId: event.id,
          type: event.providerType,
          objectId: event.objectId,
          result,
          receivedAt: now,
        },
      ],
      session === undefined ? {} : { session },
    );
    return result;
  };

  if (event.type === 'other' || event.objectId === null) return record('ignored');
  if (event.type === 'refund.updated') {
    return processRefundEvent(provider, orgId, event, event.objectId, now, record);
  }

  // The event is a notification; the session as it is now is the truth. A session the
  // provider doesn't know (for this shop) can't become known by retrying: recorded, not
  // thrown, so the provider stops redelivering it.
  let checkout: CheckoutSession;
  try {
    checkout = await provider.getCheckout({ orgId: orgId.toString(), sessionId: event.objectId });
  } catch (error) {
    if (error instanceof PaymentProviderError && error.kind === 'rejected') {
      return unknownOrder(event, record);
    }
    throw error;
  }
  const order = await OrderModel.findOne({ orgId, 'payment.sessionId': checkout.id });
  if (
    order === null ||
    checkout.metadata.orgId !== orgId.toString() ||
    checkout.metadata.orderId !== order._id.toString()
  ) {
    return unknownOrder(event, record);
  }

  if (checkout.status === 'complete' && checkout.paid) {
    if (order.status === 'pending') {
      // Paid even if the hold's time has just passed: the stock is still reserved until
      // the order is released, and the money is real (ADR 0021).
      await applyTransition(orgId, order._id, 'pending', 'paid', {
        actorUserId: null,
        reason: 'Paid online',
        expired: false,
        now,
        ignoreHold: true,
        sessionId: checkout.id,
        paymentSet: {
          'payment.status': 'paid',
          'payment.paymentId': checkout.paymentId,
          'payment.url': null,
        },
        beforeUpdate: async (session) => {
          await record('applied', session);
        },
      });
      return 'applied';
    }
    if (order.status === 'cancelled' && order.payment?.status !== 'late_refunded') {
      return refundLatePayment(provider, orgId, order._id, order.number, checkout, record);
    }
    return record('no_change');
  }

  if (checkout.status === 'expired' && order.status === 'pending') {
    // The payment window closed unpaid: release the stock now rather than at the hold's
    // end, 10 minutes later (ADR 0021 §3).
    await applyTransition(orgId, order._id, 'pending', 'cancelled', {
      actorUserId: null,
      reason: 'Payment window closed',
      expired: true,
      now,
      sessionId: checkout.id,
      paymentSet: { 'payment.status': 'expired', 'payment.url': null },
      beforeUpdate: async (session) => {
        await record('applied', session);
      },
    });
    return 'applied';
  }

  return record('no_change');
}

/**
 * A payment for an order that was already cancelled: refund it in full (ADR 0021 §4). The
 * refund is keyed by the session, so a repeated event (or two racing) refunds once; the
 * provider returns the first refund for the same key.
 */
async function refundLatePayment(
  provider: PaymentProvider,
  orgId: Types.ObjectId,
  orderId: Types.ObjectId,
  orderNumber: number,
  checkout: CheckoutSession,
  record: (result: PaymentEventResult, session?: ClientSession) => Promise<PaymentEventResult>,
): Promise<ProcessResult> {
  if (checkout.paymentId === null) throw new Error('A paid session has no payment id');
  const refund = await provider.refund({
    orgId: orgId.toString(),
    orderId: orderId.toString(),
    paymentId: checkout.paymentId,
    amountMinor: checkout.amountMinor,
    idempotencyKey: `late-refund:${checkout.id}`,
  });

  await inTransaction(async (session) => {
    await record('late_refunded', session);
    await OrderModel.updateOne(
      { orgId, _id: orderId, status: 'cancelled', 'payment.sessionId': checkout.id },
      {
        $set: {
          'payment.status': 'late_refunded',
          'payment.paymentId': checkout.paymentId,
          'payment.refundId': refund.id,
          'payment.url': null,
        },
      },
      { session },
    );
  });

  getRequestContext()?.log.warn(
    { payment: { orderId: orderId.toString(), refundId: refund.id, refund: refund.status } },
    'Payment arrived after its order was cancelled: refunded',
  );
  await audit({
    action: AuditAction.PAYMENT_LATE_REFUNDED,
    orgId,
    actorUserId: null,
    targetType: 'order',
    targetId: orderId.toString(),
    meta: { number: orderNumber, amountMinor: checkout.amountMinor, refund: refund.status },
  });
  return 'late_refunded';
}

/**
 * A refund changed at the provider (ADR 0021 §6). Like a session, the refund is fetched and
 * decided on; the order comes from the refund's metadata, which we set when asking for it.
 * So an event that arrives before the refund's id was saved on the order still finds it.
 */
async function processRefundEvent(
  provider: PaymentProvider,
  orgId: Types.ObjectId,
  event: PaymentEvent,
  refundId: string,
  now: Date,
  record: (result: PaymentEventResult, session?: ClientSession) => Promise<PaymentEventResult>,
): Promise<ProcessResult> {
  let refund: Refund;
  try {
    refund = await provider.getRefund({ orgId: orgId.toString(), refundId });
  } catch (error) {
    if (error instanceof PaymentProviderError && error.kind === 'rejected') {
      return unknownOrder(event, record);
    }
    throw error;
  }
  const orderId = refund.metadata.orderId;
  if (
    refund.metadata.orgId !== orgId.toString() ||
    orderId === null ||
    !Types.ObjectId.isValid(orderId)
  ) {
    return unknownOrder(event, record);
  }
  const order = await OrderModel.findOne({ orgId, _id: new Types.ObjectId(orderId) });
  const payment = order?.payment;
  if (order === null || payment?.paymentId !== refund.paymentId) {
    return unknownOrder(event, record);
  }
  // Settled already, a late payment's refund, or an earlier attempt's: nothing to do.
  if (payment.status !== 'refund_pending') return record('no_change');
  if (payment.refundId == null) {
    await attachRefund(orgId, order._id, payment.refundAttempt, refund.id);
  } else if (payment.refundId !== refund.id) {
    return record('no_change');
  }

  const result = await settleRefund(orgId, order._id, refund, {
    actorUserId: null,
    reason: 'Refund confirmed',
    now,
    orderNumber: order.number,
    record: async (session) => {
      await record('applied', session);
    },
  });
  return result === 'applied' ? 'applied' : record('no_change');
}

async function unknownOrder(
  event: PaymentEvent,
  record: (result: PaymentEventResult) => Promise<PaymentEventResult>,
): Promise<ProcessResult> {
  getRequestContext()?.log.warn(
    { payment: { eventId: event.id, objectId: event.objectId } },
    'Payment event for a session that matches no order',
  );
  return record('unknown_order');
}

function isDuplicateKey(error: unknown): boolean {
  return error instanceof mongo.MongoServerError && error.code === 11000;
}

function isInvalidTransition(error: unknown): boolean {
  return error instanceof AppError && error.code === ErrorCode.INVALID_TRANSITION;
}

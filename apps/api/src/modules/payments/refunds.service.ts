// Staff refunds of orders paid online (ADR 0021 §6).
//
// The order's money state moves like this:
//
//   paid ──request──► refund_pending ──provider says succeeded──► refunded (order refunded)
//   refund_failed ◄──provider says failed or canceled──┘
//   refund_failed ──request again (next attempt)──► refund_pending
//
// - One at a time: a conditional update claims the refund (paid or refund_failed →
//   refund_pending) before the provider is called, so a second click gets REFUND_IN_PROGRESS.
// - Never twice: the provider call is keyed `refund:<orderId>:<attempt>`. Repeating it (a
//   retry, the stuck-refund pass) returns the same refund.
// - Refunded only when confirmed: the order's status changes, and stock goes back, only
//   when the provider reports `succeeded`: in its answer, in a refund event, or when the
//   scheduled pass asks again.
import { ErrorCode, type Order } from '@stockroom/shared';
import { Types, type ClientSession } from 'mongoose';
import { AppError } from '../../lib/errors.ts';
import { getRequestContext } from '../../lib/request-context.ts';
import { withTenant } from '../../lib/tenant-context.ts';
import { AuditAction } from '../audit/audit.model.ts';
import { audit } from '../audit/audit.service.ts';
import { OrderModel, type OrderDocument } from '../orders/order.model.ts';
import { applyTransition, toOrderDto } from '../orders/orders.service.ts';
import { inTransaction } from '../orgs/orgs.service.ts';
import { OrganisationModel } from '../orgs/organisation.model.ts';
import { PaymentProviderError, type PaymentProvider, type Refund } from './provider.ts';

/** A refund the provider hasn't confirmed after this long is asked about again. */
export const STUCK_REFUND_MINUTES = 15;

/** How many stuck refunds one pass handles per shop; the rest wait for the next run. */
const STUCK_BATCH = 50;

/** Records a payment event inside the transaction that acts on it (payments.service.ts). */
export type RecordInTransaction = (session: ClientSession) => Promise<void>;

export interface RefundRequest {
  orgId: Types.ObjectId;
  /** The member asking (owner or admin: checked by the caller, as for any transition). */
  userId: string;
  order: OrderDocument;
  reason: string;
  provider: PaymentProvider | null;
  now: Date;
}

/**
 * Asks the provider to refund an order paid online, in full. Returns the order as it is
 * afterwards: usually refunded already (cards refund at once), otherwise still paid with
 * the refund pending or failed.
 */
export async function requestRefund({
  orgId,
  userId,
  order,
  reason,
  provider,
  now,
}: RefundRequest): Promise<Order> {
  const payment = order.payment;
  if (payment == null) throw new Error('requestRefund needs an order paid online');
  if (payment.status === 'refund_pending') throw refundInProgress(order);
  if (payment.status !== 'paid' && payment.status !== 'refund_failed') {
    throw new AppError(409, ErrorCode.INVALID_TRANSITION, 'Invalid status change', {
      detail: `Order #${String(order.number)} has no payment left to refund.`,
    });
  }
  if (provider?.name !== payment.provider || payment.paymentId == null) {
    throw new AppError(502, ErrorCode.PAYMENT_PROVIDER_ERROR, 'Payment provider error', {
      detail:
        "Online payments are off, so the refund can't be sent to the payment provider. Nothing was refunded.",
    });
  }

  // Claim it: of two clicks, one gets here; the other finds refund_pending.
  const claimed = await OrderModel.findOneAndUpdate(
    {
      orgId,
      _id: order._id,
      status: order.status,
      'payment.status': { $in: ['paid', 'refund_failed'] },
    },
    {
      $set: {
        'payment.status': 'refund_pending',
        'payment.refundId': null,
        'payment.refundRequestedAt': now,
      },
      $inc: { 'payment.refundAttempt': 1 },
    },
    { returnDocument: 'after' },
  );
  if (claimed?.payment == null) {
    const current = await OrderModel.findOne({ orgId, _id: order._id });
    if (current?.payment?.status === 'refund_pending') throw refundInProgress(current);
    throw new AppError(409, ErrorCode.INVALID_TRANSITION, 'Invalid status change', {
      detail: `Order #${String(order.number)} changed meanwhile: reload it and try again.`,
    });
  }
  const attempt = claimed.payment.refundAttempt;
  const actorUserId = new Types.ObjectId(userId);
  await audit({
    action: AuditAction.PAYMENT_REFUND_REQUESTED,
    orgId,
    actorUserId,
    targetType: 'order',
    targetId: order._id.toString(),
    meta: { number: order.number, amountMinor: order.totalMinor, attempt },
  });

  let refund: Refund;
  try {
    refund = await provider.refund({
      orgId: orgId.toString(),
      orderId: order._id.toString(),
      paymentId: payment.paymentId,
      amountMinor: order.totalMinor,
      idempotencyKey: refundKey(order._id, attempt),
    });
  } catch (error) {
    if (error instanceof PaymentProviderError && error.kind === 'rejected') {
      // Refused outright: nothing went back. Staff see it failed and can try again.
      await markFailed(orgId, order._id, { refundAttempt: attempt }, order.number, null);
      throw new AppError(502, ErrorCode.PAYMENT_PROVIDER_ERROR, 'Payment provider error', {
        detail: `The payment provider refused the refund (${error.message}). Nothing was refunded.`,
        cause: error,
      });
    }
    // No answer: the refund may or may not exist. It stays pending, and the scheduled pass
    // asks again with the same key, which can't refund twice.
    throw new AppError(502, ErrorCode.PAYMENT_PROVIDER_ERROR, 'Payment provider error', {
      detail: `The payment provider didn't answer. The refund stays pending and is checked again within ${String(STUCK_REFUND_MINUTES * 2)} minutes; it can't be paid out twice.`,
      cause: error,
    });
  }

  await attachRefund(orgId, order._id, attempt, refund.id);
  await settleRefund(orgId, order._id, refund, {
    actorUserId,
    reason,
    now,
    orderNumber: order.number,
  });
  const after = await OrderModel.findOne({ orgId, _id: order._id });
  if (after === null) throw new Error('The order disappeared during its refund');
  return toOrderDto(after);
}

export interface SettleOptions {
  /** Who the status change is credited to: the member who asked, or null (the provider). */
  actorUserId: Types.ObjectId | null;
  reason: string;
  now: Date;
  orderNumber: number;
  /** A refund event records itself in the same transaction (ADR 0020). */
  record?: RecordInTransaction;
}

/**
 * Applies the provider's answer about a pending refund (already attached to the order).
 * `applied` when it changed the order; `no_change` when the refund is still on its way, or
 * the order was settled meanwhile (another delivery, another path).
 */
export async function settleRefund(
  orgId: Types.ObjectId,
  orderId: Types.ObjectId,
  refund: Refund,
  { actorUserId, reason, now, orderNumber, record }: SettleOptions,
): Promise<'applied' | 'no_change'> {
  const pendingThis = {
    'payment.status': 'refund_pending' as const,
    'payment.refundId': refund.id,
  };

  if (refund.status === 'succeeded') {
    const order = await OrderModel.findOne({ orgId, _id: orderId, ...pendingThis });
    if (order === null) return 'no_change';
    try {
      await applyTransition(orgId, orderId, order.status, 'refunded', {
        actorUserId,
        reason,
        expired: false,
        now,
        paymentMatch: pendingThis,
        paymentSet: { 'payment.status': 'refunded', 'payment.refundRequestedAt': null },
        ...(record === undefined ? {} : { beforeUpdate: record }),
      });
      return 'applied';
    } catch (error) {
      // Settled by someone else between the read and the update.
      if (error instanceof AppError && error.code === ErrorCode.INVALID_TRANSITION) {
        return 'no_change';
      }
      throw error;
    }
  }

  if (refund.status === 'failed' || refund.status === 'canceled') {
    const changed = await markFailed(
      orgId,
      orderId,
      { refundId: refund.id },
      orderNumber,
      refund.status,
      record,
    );
    return changed ? 'applied' : 'no_change';
  }

  // pending or requires_action: the provider is still working on it.
  return 'no_change';
}

/** The refund the provider made for this attempt, saved before its outcome is applied. */
export async function attachRefund(
  orgId: Types.ObjectId,
  orderId: Types.ObjectId,
  attempt: number,
  refundId: string,
): Promise<void> {
  await OrderModel.updateOne(
    {
      orgId,
      _id: orderId,
      'payment.status': 'refund_pending',
      'payment.refundAttempt': attempt,
      'payment.refundId': null,
    },
    { $set: { 'payment.refundId': refundId } },
  );
}

/** Marks the pending refund matching `match` failed. True if this call changed it. */
async function markFailed(
  orgId: Types.ObjectId,
  orderId: Types.ObjectId,
  match: { refundId: string } | { refundAttempt: number },
  orderNumber: number,
  providerStatus: Refund['status'] | null,
  record?: RecordInTransaction,
): Promise<boolean> {
  const filter = {
    orgId,
    _id: orderId,
    'payment.status': 'refund_pending' as const,
    ...('refundId' in match
      ? { 'payment.refundId': match.refundId }
      : { 'payment.refundAttempt': match.refundAttempt }),
  };
  const changed = await inTransaction(async (session) => {
    const result = await OrderModel.updateOne(
      filter,
      { $set: { 'payment.status': 'refund_failed', 'payment.refundRequestedAt': null } },
      { session },
    );
    if (result.modifiedCount !== 1) return false;
    // Recorded only with a change: otherwise the caller records the event as no_change.
    if (record !== undefined) await record(session);
    return true;
  });
  if (changed) {
    getRequestContext()?.log.warn(
      { payment: { orderId: orderId.toString(), refund: providerStatus } },
      'Refund failed',
    );
    await audit({
      action: AuditAction.PAYMENT_REFUND_FAILED,
      orgId,
      actorUserId: null,
      targetType: 'order',
      targetId: orderId.toString(),
      meta: { number: orderNumber, ...(providerStatus === null ? {} : { providerStatus }) },
    });
  }
  return changed;
}

// ---------------------------------------------------------------------------------------
// The scheduled pass: refunds left pending (ADR 0021 §6)

export interface StuckRefundsResult {
  /** Refunds whose outcome was applied now (refunded or failed). */
  settled: number;
  /** Still pending at the provider, or it couldn't be reached: tried again next run. */
  pending: number;
}

/**
 * Finishes refunds left in `refund_pending` for longer than STUCK_REFUND_MINUTES: the API
 * stopped between asking the provider and saving the answer, the provider didn't answer,
 * or the refund was still in progress and its event never came. Asking again uses the
 * same key, so it can't refund twice. Safe to run twice at once.
 */
export async function settleStuckRefunds(
  provider: PaymentProvider,
  now = new Date(),
): Promise<StuckRefundsResult> {
  const result: StuckRefundsResult = { settled: 0, pending: 0 };
  const before = new Date(now.getTime() - STUCK_REFUND_MINUTES * 60_000);
  for await (const org of OrganisationModel.find({}).select({ _id: 1 }).cursor()) {
    await withTenant(org._id, async () => {
      const stuck = await OrderModel.find({
        orgId: org._id,
        'payment.status': 'refund_pending',
        'payment.refundRequestedAt': { $lte: before },
      }).limit(STUCK_BATCH);
      for (const order of stuck) {
        const outcome = await settleOneStuck(provider, org._id, order, now);
        result[outcome] += 1;
      }
    });
  }
  return result;
}

async function settleOneStuck(
  provider: PaymentProvider,
  orgId: Types.ObjectId,
  order: OrderDocument,
  now: Date,
): Promise<keyof StuckRefundsResult> {
  const payment = order.payment;
  // Payments switched to another provider since: nothing here can ask the old one.
  if (payment?.provider !== provider.name || payment.paymentId == null) {
    return 'pending';
  }
  const options = {
    actorUserId: null,
    reason: 'Refund confirmed',
    now,
    orderNumber: order.number,
  };
  try {
    let refund: Refund;
    if (payment.refundId == null) {
      refund = await provider.refund({
        orgId: orgId.toString(),
        orderId: order._id.toString(),
        paymentId: payment.paymentId,
        amountMinor: order.totalMinor,
        idempotencyKey: refundKey(order._id, payment.refundAttempt),
      });
      await attachRefund(orgId, order._id, payment.refundAttempt, refund.id);
    } else {
      refund = await provider.getRefund({ orgId: orgId.toString(), refundId: payment.refundId });
    }
    return (await settleRefund(orgId, order._id, refund, options)) === 'applied'
      ? 'settled'
      : 'pending';
  } catch (error) {
    if (error instanceof PaymentProviderError && error.kind === 'rejected') {
      const changed = await markFailed(
        orgId,
        order._id,
        { refundAttempt: payment.refundAttempt },
        order.number,
        null,
      );
      return changed ? 'settled' : 'pending';
    }
    if (error instanceof PaymentProviderError) return 'pending';
    throw error;
  }
}

/** The idempotency key of one refund attempt: the same attempt never refunds twice. */
export function refundKey(orderId: Types.ObjectId, attempt: number): string {
  return `refund:${orderId.toString()}:${String(attempt)}`;
}

function refundInProgress(order: { number: number }): AppError {
  return new AppError(409, ErrorCode.REFUND_IN_PROGRESS, 'Refund in progress', {
    detail: `A refund for order #${String(order.number)} is already on its way. It shows as refunded once the payment provider confirms it.`,
  });
}

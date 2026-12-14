// The simulated payment provider (ADR 0019): the live demo's stand-in for Stripe, which
// doesn't support this project's country and whose free sandbox lasts 7 days.
//
// It behaves like Stripe where processing depends on it:
// - sessions are created idempotently by key, expire at `expiresAt`, and can be expired early;
// - a session is paid once; paying an expired session is refused;
// - refunds are idempotent by key.
// Its events (from the demo page's buttons) go through the same processPaymentEvent as
// Stripe's, delivered twice on purpose (simulated.routes.ts).
import { randomBytes } from 'node:crypto';
import { mongo, Types } from 'mongoose';
import { withTenant } from '../../../lib/tenant-context.ts';
import {
  PaymentProviderError,
  type CheckoutInput,
  type CheckoutSession,
  type PaymentEvent,
  type PaymentProvider,
  type Refund,
  type RefundInput,
  type RefundRef,
  type SessionRef,
} from '../provider.ts';
import { SimulatedPaymentModel, type SimulatedPaymentDocument } from './simulated-payment.model.ts';

export interface SimulatedProvider extends PaymentProvider {
  readonly name: 'simulated';
  /** The session behind the demo payment page, brought up to date (expired when due). */
  findSession(ref: SessionRef, now?: Date): Promise<SimulatedPaymentDocument | null>;
  /**
   * The demo's "Pay" button: completes an open session. Returns the event to deliver, or
   * null if it was already paid (pressing Pay twice). Throws `expired` when it is too late.
   */
  pay(ref: SessionRef, now?: Date): Promise<PaymentEvent | null>;
  /** The demo's "Cancel" button: closes the page now. The event to deliver, or null. */
  cancel(ref: SessionRef, now?: Date): Promise<PaymentEvent | null>;
}

/** Thrown by `pay` when the session's window has closed. */
export class SimulatedSessionExpiredError extends Error {
  constructor() {
    super('The payment window has closed');
    this.name = 'SimulatedSessionExpiredError';
  }
}

/** 128 random bits: the session id is the only key to the demo payment page. */
function randomId(prefix: string): string {
  return `${prefix}_${randomBytes(16).toString('hex')}`;
}

export function createSimulatedProvider({ appOrigin }: { appOrigin: string }): SimulatedProvider {
  /** Expires a session whose time has passed: Stripe does that on its own clock. */
  async function upToDate(
    doc: SimulatedPaymentDocument,
    now: Date,
  ): Promise<SimulatedPaymentDocument> {
    if (doc.status !== 'open' || doc.expiresAt > now) return doc;
    return (
      (await SimulatedPaymentModel.findOneAndUpdate(
        { orgId: doc.orgId, sessionId: doc.sessionId, status: 'open' },
        { $set: { status: 'expired' } },
        { returnDocument: 'after' },
      )) ?? (await mustFind({ orgId: doc.orgId.toString(), sessionId: doc.sessionId }))
    );
  }

  async function mustFind(ref: SessionRef): Promise<SimulatedPaymentDocument> {
    const doc = await SimulatedPaymentModel.findOne({
      orgId: ref.orgId,
      sessionId: ref.sessionId,
    });
    if (doc === null) throw new PaymentProviderError('rejected', 'No such checkout session');
    return doc;
  }

  function event(doc: SimulatedPaymentDocument, type: PaymentEvent['type']): PaymentEvent {
    return {
      id: randomId('sim_evt'),
      type,
      providerType:
        type === 'checkout.completed' ? 'checkout.session.completed' : 'checkout.session.expired',
      objectId: doc.sessionId,
      orgId: doc.orgId.toString(),
    };
  }

  return {
    name: 'simulated',

    createCheckout: (input: CheckoutInput) =>
      withTenant(input.orgId, async () => {
        const existing = await SimulatedPaymentModel.findOne({
          orgId: input.orgId,
          idempotencyKey: input.idempotencyKey,
        });
        if (existing !== null) return toSession(existing);
        const sessionId = randomId('sim_cs');
        const lines = input.lines.map((line) => ({
          name: line.name,
          quantity: line.quantity,
          amountMinor: line.unitAmountMinor * line.quantity,
        }));
        try {
          const created = await SimulatedPaymentModel.create({
            orgId: new Types.ObjectId(input.orgId),
            sessionId,
            idempotencyKey: input.idempotencyKey,
            orderId: input.orderId,
            status: 'open',
            currency: input.currency,
            amountMinor: lines.reduce((sum, line) => sum + line.amountMinor, 0),
            lines,
            returnUrl: input.returnUrl,
            url: `${appOrigin}/shop/${encodeURIComponent(input.shopSlug)}/pay/${sessionId}`,
            expiresAt: input.expiresAt,
          });
          return toSession(created);
        } catch (error) {
          // The same key at the same moment: the other call created it; return that one.
          if (isDuplicateKey(error)) {
            const raced = await SimulatedPaymentModel.findOne({
              orgId: input.orgId,
              idempotencyKey: input.idempotencyKey,
            });
            if (raced !== null) return toSession(raced);
          }
          throw error;
        }
      }),

    getCheckout: (ref) =>
      withTenant(ref.orgId, async () => toSession(await upToDate(await mustFind(ref), new Date()))),

    expireCheckout: (ref) =>
      withTenant(ref.orgId, async () => {
        const expired = await SimulatedPaymentModel.findOneAndUpdate(
          { orgId: ref.orgId, sessionId: ref.sessionId, status: 'open' },
          { $set: { status: 'expired' } },
          { returnDocument: 'after' },
        );
        return toSession(expired ?? (await mustFind(ref)));
      }),

    refund: (input: RefundInput) =>
      withTenant(input.orgId, async () => {
        const filter = { orgId: input.orgId, paymentId: input.paymentId };
        // Added only if no refund has this key yet, so a repeated call adds nothing.
        await SimulatedPaymentModel.updateOne(
          { ...filter, 'refunds.idempotencyKey': { $ne: input.idempotencyKey } },
          {
            $push: {
              refunds: {
                refundId: randomId('sim_re'),
                amountMinor: input.amountMinor,
                status: 'succeeded',
                idempotencyKey: input.idempotencyKey,
                createdAt: new Date(),
              },
            },
          },
        );
        const doc = await SimulatedPaymentModel.findOne(filter);
        const refund = doc?.refunds.find((r) => r.idempotencyKey === input.idempotencyKey);
        if (doc == null || refund === undefined) {
          throw new PaymentProviderError('rejected', 'No such payment');
        }
        return toRefund(doc, refund);
      }),

    getRefund: (ref: RefundRef) =>
      withTenant(ref.orgId, async () => {
        const doc = await SimulatedPaymentModel.findOne({
          orgId: ref.orgId,
          'refunds.refundId': ref.refundId,
        });
        const refund = doc?.refunds.find((r) => r.refundId === ref.refundId);
        if (doc == null || refund === undefined) {
          throw new PaymentProviderError('rejected', 'No such refund');
        }
        return toRefund(doc, refund);
      }),

    findSession: (ref, now = new Date()) =>
      withTenant(ref.orgId, async () => {
        const doc = await SimulatedPaymentModel.findOne({
          orgId: ref.orgId,
          sessionId: ref.sessionId,
        });
        return doc === null ? null : upToDate(doc, now);
      }),

    pay: (ref, now = new Date()) =>
      withTenant(ref.orgId, async () => {
        const paid = await SimulatedPaymentModel.findOneAndUpdate(
          {
            orgId: ref.orgId,
            sessionId: ref.sessionId,
            status: 'open',
            expiresAt: { $gt: now },
          },
          { $set: { status: 'complete', paymentId: randomId('sim_pay') } },
          { returnDocument: 'after' },
        );
        if (paid !== null) return event(paid, 'checkout.completed');
        const current = await upToDate(await mustFind(ref), now);
        if (current.status === 'expired') throw new SimulatedSessionExpiredError();
        return null; // already paid
      }),

    cancel: (ref, now = new Date()) =>
      withTenant(ref.orgId, async () => {
        const cancelled = await SimulatedPaymentModel.findOneAndUpdate(
          { orgId: ref.orgId, sessionId: ref.sessionId, status: 'open' },
          { $set: { status: 'expired' } },
          { returnDocument: 'after' },
        );
        if (cancelled !== null) return event(cancelled, 'checkout.expired');
        await upToDate(await mustFind(ref), now);
        return null;
      }),
  };
}

function toSession(doc: SimulatedPaymentDocument): CheckoutSession {
  return {
    id: doc.sessionId,
    status: doc.status,
    paid: doc.status === 'complete',
    paymentId: doc.paymentId ?? null,
    url: doc.status === 'open' ? doc.url : null,
    expiresAt: doc.expiresAt,
    amountMinor: doc.amountMinor,
    currency: doc.currency,
    metadata: { orgId: doc.orgId.toString(), orderId: doc.orderId },
  };
}

function toRefund(
  doc: SimulatedPaymentDocument,
  refund: SimulatedPaymentDocument['refunds'][number],
): Refund {
  return {
    id: refund.refundId,
    status: refund.status,
    amountMinor: refund.amountMinor,
    paymentId: doc.paymentId ?? '',
    metadata: { orgId: doc.orgId.toString(), orderId: doc.orderId },
  };
}

function isDuplicateKey(error: unknown): boolean {
  return error instanceof mongo.MongoServerError && error.code === 11000;
}

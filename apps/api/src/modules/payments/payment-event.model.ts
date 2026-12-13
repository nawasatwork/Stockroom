// Payment events already processed (ADR 0020). The unique index is the "once only": the
// record is inserted in the same transaction as the order change it causes, so an event is
// either fully processed and recorded, or neither, and a second delivery finds the record.
import { paymentProviderNameSchema } from '@stockroom/shared';
import { model, Schema, type HydratedDocumentFromSchema } from 'mongoose';
import { tenantScoped } from '../../db/tenant-scoped.ts';

/** Longer than any provider keeps retrying (Stripe: 3 days in live mode). */
export const PAYMENT_EVENT_RETENTION_SECONDS = 30 * 24 * 60 * 60;

/** What processing an event did, for support and for tests. */
export const PAYMENT_EVENT_RESULTS = [
  /** The order changed (paid, or cancelled when the payment window closed). */
  'applied',
  /** Nothing to do: the order was already in the state the event describes, or later. */
  'no_change',
  /** Paid after the order was cancelled: refunded automatically (ADR 0021). */
  'late_refunded',
  /** The session matches no order of this shop. */
  'unknown_order',
  /** A type we don't act on. */
  'ignored',
] as const;
export type PaymentEventResult = (typeof PAYMENT_EVENT_RESULTS)[number];

const paymentEventSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    provider: { type: String, enum: paymentProviderNameSchema.options, required: true },
    eventId: { type: String, required: true },
    type: { type: String, required: true },
    objectId: { type: String, default: null },
    result: { type: String, enum: PAYMENT_EVENT_RESULTS, required: true },
    receivedAt: { type: Date, required: true },
  },
  { versionKey: false },
);

paymentEventSchema.plugin(tenantScoped);

paymentEventSchema.index({ orgId: 1, provider: 1, eventId: 1 }, { unique: true });
// A TTL index can only have one field. MongoDB uses it to delete, never to answer our
// queries, so it is the same exception to ADR 0012 as the invites' TTL index.
paymentEventSchema.index(
  { receivedAt: 1 },
  { expireAfterSeconds: PAYMENT_EVENT_RETENTION_SECONDS },
);

export type PaymentEventDocument = HydratedDocumentFromSchema<typeof paymentEventSchema>;

export const PaymentEventModel = model('PaymentEvent', paymentEventSchema, 'paymentEvents');

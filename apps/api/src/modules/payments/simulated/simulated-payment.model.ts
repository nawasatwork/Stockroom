// The simulated provider's own records (ADR 0019): what Stripe would keep on its side, kept
// here so the demo can "fetch the session" like the Stripe adapter does. Tenant-scoped like
// everything else; the shop comes from the URL of the demo payment page.
import { currencySchema } from '@stockroom/shared';
import { model, Schema, type HydratedDocumentFromSchema } from 'mongoose';
import { tenantScoped } from '../../../db/tenant-scoped.ts';

/** Kept as long as payment events are (a refund can come much later in real life). */
export const SIMULATED_RETENTION_SECONDS = 30 * 24 * 60 * 60;

const lineSchema = new Schema(
  {
    name: { type: String, required: true },
    quantity: { type: Number, required: true },
    amountMinor: { type: Number, required: true },
  },
  { _id: false },
);

const refundSchema = new Schema(
  {
    refundId: { type: String, required: true },
    amountMinor: { type: Number, required: true },
    status: { type: String, enum: ['pending', 'succeeded', 'failed'], required: true },
    idempotencyKey: { type: String, required: true },
    createdAt: { type: Date, required: true },
  },
  { _id: false },
);

const simulatedPaymentSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    sessionId: { type: String, required: true },
    /** Repeating createCheckout with this key returns this session (like Stripe's). */
    idempotencyKey: { type: String, required: true },
    orderId: { type: String, required: true },
    status: { type: String, enum: ['open', 'complete', 'expired'], required: true },
    paymentId: { type: String, default: null },
    currency: { type: String, enum: currencySchema.options, required: true },
    amountMinor: { type: Number, required: true },
    lines: { type: [lineSchema], required: true },
    returnUrl: { type: String, required: true },
    url: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    refunds: { type: [refundSchema], default: [] },
  },
  { timestamps: true, versionKey: false },
);

simulatedPaymentSchema.plugin(tenantScoped);

simulatedPaymentSchema.index({ orgId: 1, sessionId: 1 }, { unique: true });
simulatedPaymentSchema.index({ orgId: 1, idempotencyKey: 1 }, { unique: true });
simulatedPaymentSchema.index(
  { orgId: 1, paymentId: 1 },
  { partialFilterExpression: { paymentId: { $type: 'string' } } },
);
// TTL: one field only, used by MongoDB to delete (the same exception as invites).
simulatedPaymentSchema.index({ createdAt: 1 }, { expireAfterSeconds: SIMULATED_RETENTION_SECONDS });

export type SimulatedPaymentDocument = HydratedDocumentFromSchema<typeof simulatedPaymentSchema>;

export const SimulatedPaymentModel = model(
  'SimulatedPayment',
  simulatedPaymentSchema,
  'simulatedPayments',
);

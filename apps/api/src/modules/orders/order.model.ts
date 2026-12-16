// An order: a snapshot of what was bought and at what price, its status (ADR 0017) and its
// history. Tenant-scoped (ADR 0012); every index starts with orgId.
import {
  currencySchema,
  orderSourceSchema,
  orderStatusSchema,
  paymentProviderNameSchema,
  paymentStatusSchema,
} from '@stockroom/shared';
import { model, Schema, type HydratedDocumentFromSchema } from 'mongoose';
import { tenantScoped } from '../../db/tenant-scoped.ts';

const lineSchema = new Schema(
  {
    variantId: { type: Schema.Types.ObjectId, required: true },
    productId: { type: Schema.Types.ObjectId, required: true },
    sku: { type: String, required: true },
    name: { type: String, required: true },
    title: { type: String, default: '' },
    unitPriceMinor: { type: Number, required: true, min: 0 },
    quantity: { type: Number, required: true, min: 1 },
    lineTotalMinor: { type: Number, required: true, min: 0 },
  },
  { _id: false },
);

const historySchema = new Schema(
  {
    from: { type: String, enum: [...orderStatusSchema.options, null], default: null },
    to: { type: String, enum: orderStatusSchema.options, required: true },
    at: { type: Date, required: true },
    /** Null for the system (an expired hold) and public checkouts. */
    actorUserId: { type: Schema.Types.ObjectId, default: null },
    /** Instead of a user: the API key that did it (ADR 0027). */
    actorKeyId: { type: Schema.Types.ObjectId, default: null },
    reason: { type: String, default: '' },
  },
  { _id: false },
);

const customerSchema = new Schema(
  {
    name: { type: String, required: true },
    /** Personal data: shown to members only, never logged (design note). */
    email: { type: String, default: null },
  },
  { _id: false },
);

/** Paying online (M3, ADR 0021): the provider's session and the money state. */
const paymentSchema = new Schema(
  {
    provider: { type: String, enum: paymentProviderNameSchema.options, required: true },
    sessionId: { type: String, required: true },
    status: { type: String, enum: paymentStatusSchema.options, required: true },
    /** The payment page, while the session is open. */
    url: { type: String, default: null },
    expiresAt: { type: Date, required: true },
    /** The payment to refund, once paid. */
    paymentId: { type: String, default: null },
    /** The refund, once the provider made one (a late payment's, or one staff asked for). */
    refundId: { type: String, default: null },
    /** Staff refunds asked for so far: the next one's idempotency key (ADR 0021 §6). */
    refundAttempt: { type: Number, default: 0 },
    /** When the current staff refund was asked for: stuck ones are re-checked later. */
    refundRequestedAt: { type: Date, default: null },
  },
  { _id: false },
);

const orderSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    number: { type: Number, required: true, immutable: true },
    source: { type: String, enum: orderSourceSchema.options, required: true },
    status: { type: String, enum: orderStatusSchema.options, required: true },
    customer: { type: customerSchema, required: true },
    currency: { type: String, enum: currencySchema.options, required: true },
    lines: { type: [lineSchema], required: true },
    totalMinor: { type: Number, required: true, min: 0 },
    /** Set while pending; null once the order leaves pending. */
    holdUntil: { type: Date, default: null },
    history: { type: [historySchema], default: [] },
    /** The member who entered a staff order; null for a public checkout. */
    createdBy: { type: Schema.Types.ObjectId, default: null },
    /**
     * Checkout orders: SHA-256 of the token in the customer's private link (like invite
     * tokens). The token itself is never stored. Absent on staff orders.
     */
    publicTokenHash: { type: String },
    /** Checkout orders paid online; null for staff orders and while payments are off. */
    payment: { type: paymentSchema, default: null },
  },
  { timestamps: true, versionKey: false },
);

orderSchema.plugin(tenantScoped);

// Also the order list, newest first (read backwards), and lookup by number.
orderSchema.index({ orgId: 1, number: 1 }, { unique: true });
// The list filtered by status, and searched by the start of a customer's email.
orderSchema.index({ orgId: 1, status: 1, number: -1 });
orderSchema.index({ orgId: 1, 'customer.email': 1, number: -1 });
// Releasing expired holds: the shop's pending orders past their time (ADR 0016).
orderSchema.index({ orgId: 1, status: 1, holdUntil: 1 });
// Releasing expired holds on the variants a new order wants, before reserving them.
orderSchema.index({ orgId: 1, 'lines.variantId': 1, status: 1, holdUntil: 1 });
// A customer's order page: the shop comes from the URL, so this lookup starts with orgId
// too (no exception to ADR 0012, unlike invites). Partial: staff orders have no token.
orderSchema.index(
  { orgId: 1, publicTokenHash: 1 },
  { unique: true, partialFilterExpression: { publicTokenHash: { $type: 'string' } } },
);
// A payment event's order: the shop comes from the session's signed metadata (ADR 0020).
orderSchema.index(
  { orgId: 1, 'payment.sessionId': 1 },
  { unique: true, partialFilterExpression: { 'payment.sessionId': { $type: 'string' } } },
);
// Refunds the provider hasn't confirmed: the scheduled pass re-checks the old ones.
orderSchema.index(
  { orgId: 1, 'payment.refundRequestedAt': 1 },
  { partialFilterExpression: { 'payment.status': 'refund_pending' } },
);

export type OrderDocument = HydratedDocumentFromSchema<typeof orderSchema>;

export const OrderModel = model('Order', orderSchema, 'orders');

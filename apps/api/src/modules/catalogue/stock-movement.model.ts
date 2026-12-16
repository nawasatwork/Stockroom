// The stock ledger: one entry per change to a variant's onHand or reserved, written in the
// same transaction as the change (ADR 0016). Append-only: nothing updates or deletes it.
import { stockMovementReasonSchema } from '@stockroom/shared';
import { model, Schema, type HydratedDocumentFromSchema } from 'mongoose';
import { tenantScoped } from '../../db/tenant-scoped.ts';

const stockMovementSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    variantId: { type: Schema.Types.ObjectId, required: true },
    productId: { type: Schema.Types.ObjectId, required: true },
    onHandDelta: { type: Number, default: 0 },
    reservedDelta: { type: Number, default: 0 },
    reason: { type: String, enum: stockMovementReasonSchema.options, required: true },
    /** The order that caused it (from the orders PR); null for adjustments. */
    orderId: { type: Schema.Types.ObjectId, default: null },
    /** Null when the system did it (an expired hold). */
    actorUserId: { type: Schema.Types.ObjectId, default: null },
    /** Instead of a user: the API key that did it (ADR 0027). */
    actorKeyId: { type: Schema.Types.ObjectId, default: null },
    note: { type: String, default: '' },
    at: { type: Date, default: () => new Date() },
  },
  { versionKey: false },
);

stockMovementSchema.plugin(tenantScoped);

// Newest first, for one variant or the whole shop; _id order is insertion order.
stockMovementSchema.index({ orgId: 1, variantId: 1, _id: -1 });
stockMovementSchema.index({ orgId: 1, _id: -1 });

export type StockMovementDocument = HydratedDocumentFromSchema<typeof stockMovementSchema>;

export const StockMovementModel = model('StockMovement', stockMovementSchema, 'stockMovements');

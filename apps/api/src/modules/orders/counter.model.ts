// Per-shop counters, for now only the order number. Tenant-scoped (ADR 0012).
//
// A document of its own rather than a field on the organisation: every order in a shop
// increments it, so orders conflict with each other (MongoDB retries one), never with
// membership changes, which write the organisation (the M1 membershipVersion lock).
import { model, Schema, type ClientSession, type Types } from 'mongoose';
import { tenantScoped } from '../../db/tenant-scoped.ts';

const counterSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    name: { type: String, required: true, enum: ['order'] },
    seq: { type: Number, default: 0 },
  },
  { versionKey: false },
);

counterSchema.plugin(tenantScoped);
counterSchema.index({ orgId: 1, name: 1 }, { unique: true });

export const CounterModel = model('Counter', counterSchema, 'counters');

/** Order numbers start here, so a shop's first order isn't "#1". */
export const FIRST_ORDER_NUMBER = 1001;

/**
 * The shop's next order number, inside the caller's transaction: if the order isn't
 * created, the number isn't used either, so numbers have no gaps from failed checkouts.
 */
export async function nextOrderNumber(
  orgId: Types.ObjectId,
  session: ClientSession,
): Promise<number> {
  const counter = await CounterModel.findOneAndUpdate(
    { orgId, name: 'order' },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: 'after', session },
  );
  return FIRST_ORDER_NUMBER - 1 + counter.seq;
}

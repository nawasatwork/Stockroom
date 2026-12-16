// What a request with an Idempotency-Key answered, so that sending it again gives the same
// answer instead of a second order (ADR 0029 §4). Tenant-scoped (ADR 0012).
import { model, Schema } from 'mongoose';
import { tenantScoped } from '../../db/tenant-scoped.ts';

/** At least this long; MongoDB removes it soon after. */
export const IDEMPOTENCY_HOURS = 24;

const idempotencySchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    /** What the client sent in the header. */
    key: { type: String, required: true, immutable: true },
    /** SHA-256 of the method, address and body: the same key must mean the same request. */
    requestHash: { type: String, required: true, immutable: true },
    /** The answer, as the text that was sent. Empty only inside the first transaction. */
    body: { type: String, default: '' },
    createdAt: { type: Date, required: true, immutable: true },
  },
  { versionKey: false },
);

idempotencySchema.plugin(tenantScoped);
idempotencySchema.index({ orgId: 1, key: 1 }, { unique: true });
idempotencySchema.index({ createdAt: 1 }, { expireAfterSeconds: IDEMPOTENCY_HOURS * 60 * 60 });

export const IdempotencyModel = model('IdempotencyRecord', idempotencySchema, 'idempotencyRecords');

// How much of the public API each shop has used (ADR 0028): one small document per shop.
// Tenant-scoped (ADR 0012). Written only by api-limit.ts, in one update.
import { model, Schema } from 'mongoose';
import { tenantScoped } from '../../db/tenant-scoped.ts';

const apiUsageSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    /** When the requests of the last minute came, without refused ones: at most 60. */
    recent: { type: [{ type: Date, required: true }], required: true },
    /** The UTC day that `usedToday` is about: "2026-12-16". */
    day: { type: String, required: true },
    usedToday: { type: Number, required: true },
    /** The last request: when it came by the database's clock, and whether it was let in. */
    at: { type: Date, required: true },
    allowed: { type: Boolean, required: true },
  },
  { versionKey: false },
);

apiUsageSchema.plugin(tenantScoped);
apiUsageSchema.index({ orgId: 1 }, { unique: true });

export const ApiUsageModel = model('ApiUsage', apiUsageSchema, 'apiUsage');

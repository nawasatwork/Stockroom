// A shop's API keys (ADR 0027). Tenant-scoped (ADR 0012).
import { API_SCOPES } from '@stockroom/shared';
import { model, Schema, type HydratedDocumentFromSchema } from 'mongoose';
import { tenantScoped } from '../../db/tenant-scoped.ts';

const apiKeySchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    name: { type: String, required: true },
    /** The key's first characters, for people. The key itself is never stored. */
    prefix: { type: String, required: true, immutable: true },
    /** SHA-256 of the key. */
    hash: { type: String, required: true, immutable: true },
    scopes: {
      type: [{ type: String, enum: API_SCOPES, required: true }],
      required: true,
      immutable: true,
    },
    createdBy: { type: Schema.Types.ObjectId, required: true, immutable: true },
    createdAt: { type: Date, required: true, immutable: true },
    /** Null: never. */
    expiresAt: { type: Date, default: null },
    /** Written at most once an hour. */
    lastUsedAt: { type: Date, default: null },
    /** Kept after revoking: order history will name the key that made a change. */
    revokedAt: { type: Date, default: null },
  },
  { versionKey: false },
);

apiKeySchema.plugin(tenantScoped);
// The lookup of every API request.
apiKeySchema.index({ hash: 1 }, { unique: true });
apiKeySchema.index({ orgId: 1, revokedAt: 1, _id: 1 });

export type ApiKeyDocument = HydratedDocumentFromSchema<typeof apiKeySchema>;

export const ApiKeyModel = model('ApiKey', apiKeySchema, 'apiKeys');

// Where a shop's events go (webhookEndpoints), and what was sent there (webhookDeliveries).
// Tenant-scoped (ADR 0012, ADR 0024).
import {
  ORDER_EVENT_TYPES,
  webhookDeliveryStatusSchema,
  webhookDisabledReasonSchema,
} from '@stockroom/shared';
import { model, Schema, type HydratedDocumentFromSchema } from 'mongoose';
import { tenantScoped } from '../../db/tenant-scoped.ts';

const endpointSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    /** May contain a key of the receiver's own: shown to owners and admins, never logged. */
    url: { type: String, required: true },
    events: { type: [{ type: String, enum: ORDER_EVENT_TYPES, required: true }], required: true },
    /** Encrypted (ADR 0026). Signing needs the original, so a hash won't do. */
    secret: { type: String, required: true },
    /** The one it replaced, also encrypted, which signs too until `previousSecretUntil`. */
    previousSecret: { type: String, default: null },
    previousSecretUntil: { type: Date, default: null },
    enabled: { type: Boolean, default: true, required: true },
    disabledReason: {
      type: String,
      enum: [...webhookDisabledReasonSchema.options, null],
      default: null,
    },
    /** Deliveries in a row that failed for good; back to 0 with the next success. */
    failuresInARow: { type: Number, default: 0, required: true },
  },
  { timestamps: true, versionKey: false },
);

endpointSchema.plugin(tenantScoped);
endpointSchema.index({ orgId: 1, _id: 1 });

export type WebhookEndpointDocument = HydratedDocumentFromSchema<typeof endpointSchema>;

export const WebhookEndpointModel = model('WebhookEndpoint', endpointSchema, 'webhookEndpoints');

const attemptSchema = new Schema(
  {
    at: { type: Date, required: true },
    durationMs: { type: Number, required: true },
    statusCode: { type: Number, default: null },
    error: { type: String, default: null },
    response: { type: String, default: '' },
  },
  { _id: false },
);

const RETENTION_SECONDS = 30 * 24 * 60 * 60;

const deliverySchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    endpointId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    /** Absent on a test event. */
    eventId: { type: Schema.Types.ObjectId, immutable: true },
    /** The `webhook-id` header: made from the event, the same on every attempt. */
    messageId: { type: String, required: true, immutable: true },
    type: { type: String, required: true, immutable: true },
    /** The exact text that is signed and sent, so every attempt sends the same. */
    body: { type: String, required: true, immutable: true },
    status: {
      type: String,
      enum: webhookDeliveryStatusSchema.options,
      default: 'pending',
      required: true,
    },
    attempts: { type: [attemptSchema], default: [] },
    nextAttemptAt: { type: Date, default: null },
    createdAt: { type: Date, required: true, immutable: true },
  },
  { versionKey: false },
);

deliverySchema.plugin(tenantScoped);

// The log, newest first; all of it or one status (the dead ones).
deliverySchema.index({ orgId: 1, endpointId: 1, _id: -1 });
deliverySchema.index({ orgId: 1, endpointId: 1, status: 1, _id: -1 });
// One delivery per event and endpoint, however often the event is dispatched.
deliverySchema.index(
  { orgId: 1, endpointId: 1, eventId: 1 },
  { unique: true, partialFilterExpression: { eventId: { $type: 'objectId' } } },
);
// The exception to "orgId first": MongoDB's own clean-up, no query of ours.
deliverySchema.index({ createdAt: 1 }, { expireAfterSeconds: RETENTION_SECONDS });

export type WebhookDeliveryDocument = HydratedDocumentFromSchema<typeof deliverySchema>;

export const WebhookDeliveryModel = model('WebhookDelivery', deliverySchema, 'webhookDeliveries');

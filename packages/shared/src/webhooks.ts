// Outgoing webhooks (M4, ADR 0024): a shop's other systems hear about its orders.
import { z } from 'zod';

export const ORDER_EVENT_TYPES = [
  'order.created',
  'order.paid',
  'order.fulfilled',
  'order.cancelled',
  'order.refunded',
] as const;
export const orderEventTypeSchema = z.enum(ORDER_EVENT_TYPES);
export type OrderEventType = z.infer<typeof orderEventTypeSchema>;

/** Sent only by the "Send test event" button; nobody subscribes to it. */
export const WEBHOOK_TEST_TYPE = 'webhook.test';

export const MAX_WEBHOOK_ENDPOINTS = 5;
/** A replaced secret keeps signing for this long, so the receiver can switch calmly. */
export const WEBHOOK_SECRET_OVERLAP_HOURS = 24;
/** This many deliveries in a row that failed for good turn the endpoint off. */
export const WEBHOOK_FAILURES_TO_DISABLE = 3;

/** The API adds its own rules: https on port 443, and only public addresses. */
const urlSchema = z
  .string()
  .trim()
  .max(500)
  .pipe(z.url({ protocol: /^https?$/, error: 'Enter a full address, like https://example.com' }));

const eventsSchema = z
  .array(orderEventTypeSchema)
  .min(1, 'Choose at least one event')
  .transform((events) => ORDER_EVENT_TYPES.filter((type) => events.includes(type)));

export const createWebhookRequestSchema = z.object({ url: urlSchema, events: eventsSchema });
export type CreateWebhookRequest = z.infer<typeof createWebhookRequestSchema>;

/** Send just what changes. `enabled: true` also clears the count of failures. */
export const updateWebhookRequestSchema = z
  .object({
    url: urlSchema.optional(),
    events: eventsSchema.optional(),
    enabled: z.boolean().optional(),
  })
  .refine((changes) => Object.values(changes).some((value) => value !== undefined), {
    error: 'Change at least one setting',
  });
export type UpdateWebhookRequest = z.infer<typeof updateWebhookRequestSchema>;

/** Why it is off: a member did it, too many failures, or the receiver answered 410 Gone. */
export const webhookDisabledReasonSchema = z.enum(['member', 'failures', 'gone']);
export type WebhookDisabledReason = z.infer<typeof webhookDisabledReasonSchema>;

export const webhookEndpointSchema = z.object({
  id: z.string(),
  url: z.string(),
  events: z.array(orderEventTypeSchema),
  enabled: z.boolean(),
  disabledReason: webhookDisabledReasonSchema.nullable(),
  /** Until when the replaced secret still signs too; null if there is none. */
  previousSecretUntil: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});
export type WebhookEndpoint = z.infer<typeof webhookEndpointSchema>;

export const webhooksResponseSchema = z.object({
  /** False when this server can't store secrets: then webhooks are off. */
  available: z.boolean(),
  endpoints: z.array(webhookEndpointSchema),
});
export type WebhooksResponse = z.infer<typeof webhooksResponseSchema>;

/** The only two answers that carry the secret: creating an endpoint and replacing it. */
export const webhookWithSecretSchema = z.object({
  endpoint: webhookEndpointSchema,
  secret: z.string(),
});
export type WebhookWithSecret = z.infer<typeof webhookWithSecretSchema>;

/** `dead`: every attempt failed, and no more will be made unless someone asks. */
export const webhookDeliveryStatusSchema = z.enum(['pending', 'delivered', 'dead']);
export type WebhookDeliveryStatus = z.infer<typeof webhookDeliveryStatusSchema>;

export const webhookAttemptSchema = z.object({
  at: z.iso.datetime(),
  durationMs: z.number(),
  /** Null when there was no answer; then `error` says why. */
  statusCode: z.number().nullable(),
  error: z.string().nullable(),
  /** The start of the answer's body. Someone else's text: show it, never run it. */
  response: z.string(),
});
export type WebhookAttempt = z.infer<typeof webhookAttemptSchema>;

export const webhookDeliverySchema = z.object({
  id: z.string(),
  /** The `webhook-id` header: the same on every attempt. */
  messageId: z.string(),
  type: z.string(),
  status: webhookDeliveryStatusSchema,
  attempts: z.array(webhookAttemptSchema),
  /** About when the next attempt is; null when there won't be one. */
  nextAttemptAt: z.iso.datetime().nullable(),
  /** Exactly what is sent. */
  body: z.string(),
  createdAt: z.iso.datetime(),
});
export type WebhookDelivery = z.infer<typeof webhookDeliverySchema>;

export const webhookDeliveriesQuerySchema = z.object({
  status: webhookDeliveryStatusSchema.optional(),
  before: z
    .string()
    .regex(/^[0-9a-f]{24}$/, 'Must be a cursor from a previous page')
    .optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export type WebhookDeliveriesQuery = z.infer<typeof webhookDeliveriesQuerySchema>;

/** Newest first. Pass `nextCursor` back as `before`; null on the last page. */
export const webhookDeliveriesResponseSchema = z.object({
  deliveries: z.array(webhookDeliverySchema),
  nextCursor: z.string().nullable(),
});
export type WebhookDeliveriesResponse = z.infer<typeof webhookDeliveriesResponseSchema>;

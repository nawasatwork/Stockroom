// Words and small decisions for the webhook pages (ADR 0024).
import {
  WEBHOOK_FAILURES_TO_DISABLE,
  type OrderEventType,
  type WebhookAttempt,
  type WebhookDeliveryStatus,
  type WebhookEndpoint,
} from '@stockroom/shared';

export const EVENT_LABELS: Record<OrderEventType, string> = {
  'order.created': 'Order placed',
  'order.paid': 'Order paid',
  'order.fulfilled': 'Order fulfilled',
  'order.cancelled': 'Order cancelled',
  'order.refunded': 'Order refunded',
};

export const DELIVERY_LABELS: Record<WebhookDeliveryStatus, string> = {
  pending: 'Trying',
  delivered: 'Delivered',
  dead: 'Failed',
};

/** Why an endpoint is off, and what to do; null while it is on. */
export function offText({ enabled, disabledReason }: WebhookEndpoint): string | null {
  if (enabled) return null;
  switch (disabledReason) {
    case 'failures':
      return `Turned off after ${String(WEBHOOK_FAILURES_TO_DISABLE)} deliveries in a row failed for good. Fix the receiver, turn it on, and send the failed ones again.`;
    case 'gone':
      return 'Turned off because the receiver answered "410 Gone", which means it wants no more events.';
    case 'member':
    case null:
      return 'Turned off. Events that happen now are not sent later.';
  }
}

/** "HTTP 500 in 84 ms", or why there was no answer. */
export function attemptText({ statusCode, error, durationMs }: WebhookAttempt): string {
  const result = statusCode === null ? (error ?? 'No answer') : `HTTP ${String(statusCode)}`;
  return durationMs === 0 ? result : `${result} in ${String(durationMs)} ms`;
}

/** The body as sent is one long line; this is the same content, easier to read. */
export function prettyJson(body: string): string {
  try {
    return JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    return body;
  }
}

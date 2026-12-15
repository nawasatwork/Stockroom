// What happened in a shop, for everyone who must hear of it (ADR 0023). An event is
// written in the same transaction as the change it describes: never one without the other.
// Not the audit log, which says who did what and is kept for longer.
import type { Currency, OrderSource, OrderStatus } from '@stockroom/shared';
import { model, Schema, type HydratedDocumentFromSchema } from 'mongoose';
import { tenantScoped } from '../../db/tenant-scoped.ts';

export const ORDER_EVENT_TYPES = [
  'order.created',
  'order.paid',
  'order.fulfilled',
  'order.cancelled',
  'order.refunded',
] as const;
export type OrderEventType = (typeof ORDER_EVENT_TYPES)[number];

/** Raised when a field changes its meaning or goes away, not when one is added. */
export const ORDER_EVENT_VERSION = 1;

/**
 * The order as it was at that moment, so an event delivered hours later still describes
 * what happened. No customer name or email (an id is enough to look them up), and never
 * the customer's private link.
 */
export interface OrderEventData {
  order: {
    id: string;
    number: number;
    source: OrderSource;
    status: OrderStatus;
    currency: Currency;
    totalMinor: number;
    lines: {
      variantId: string;
      productId: string;
      sku: string;
      name: string;
      title: string;
      unitPriceMinor: number;
      quantity: number;
      lineTotalMinor: number;
    }[];
    placedAt: string;
  };
  /** Null for a new order. */
  previousStatus: OrderStatus | null;
}

const RETENTION_SECONDS = 30 * 24 * 60 * 60;

const eventSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    type: { type: String, enum: ORDER_EVENT_TYPES, required: true, immutable: true },
    version: { type: Number, required: true, immutable: true },
    /** OrderEventData: its shape goes with `version`. */
    data: { type: Schema.Types.Mixed, required: true, immutable: true },
    createdAt: { type: Date, required: true, immutable: true },
  },
  { versionKey: false },
);

eventSchema.plugin(tenantScoped);

// The shop's newest events (the live feed, ADR 0025).
eventSchema.index({ orgId: 1, _id: 1 });
// The exception to "orgId first": MongoDB's own clean-up, no query of ours.
eventSchema.index({ createdAt: 1 }, { expireAfterSeconds: RETENTION_SECONDS });

export type EventDocument = HydratedDocumentFromSchema<typeof eventSchema>;

export const EventModel = model('Event', eventSchema, 'events');

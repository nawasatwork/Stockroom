// Recording business events (ADR 0023). Called inside the transaction of the change; the
// event.dispatch job written with it tells everyone afterwards (dispatch.ts).
import type { OrderStatus } from '@stockroom/shared';
import type { ClientSession } from 'mongoose';
import { createJob, type JobRef } from '../jobs/jobs.service.ts';
import type { OrderDocument } from '../orders/order.model.ts';
import {
  EventModel,
  ORDER_EVENT_VERSION,
  type OrderEventData,
  type OrderEventType,
} from './event.model.ts';

/** The event for an order that has just become `status`. */
const EVENT_OF_STATUS = {
  pending: 'order.created',
  paid: 'order.paid',
  fulfilled: 'order.fulfilled',
  cancelled: 'order.cancelled',
  refunded: 'order.refunded',
} as const satisfies Record<OrderStatus, OrderEventType>;

/**
 * Writes the event for the status the order has now, and its dispatch job. Ring for the
 * returned job once the transaction has committed (ringJob).
 */
export async function recordOrderEvent(
  order: OrderDocument,
  previousStatus: OrderStatus | null,
  {
    session,
    at,
    sealedToken = null,
  }: {
    session: ClientSession;
    at: Date;
    /** The customer's link token, encrypted, for the "order received" email. */
    sealedToken?: string | null;
  },
): Promise<JobRef> {
  const data: OrderEventData = {
    order: {
      id: order._id.toString(),
      number: order.number,
      source: order.source,
      status: order.status,
      currency: order.currency,
      totalMinor: order.totalMinor,
      lines: order.lines.map((line) => ({
        variantId: line.variantId.toString(),
        productId: line.productId.toString(),
        sku: line.sku,
        name: line.name,
        title: line.title,
        unitPriceMinor: line.unitPriceMinor,
        quantity: line.quantity,
        lineTotalMinor: line.lineTotalMinor,
      })),
      placedAt: order.createdAt.toISOString(),
    },
    previousStatus,
  };
  const [event] = await EventModel.create(
    [
      {
        orgId: order.orgId,
        type: EVENT_OF_STATUS[order.status],
        version: ORDER_EVENT_VERSION,
        data,
        createdAt: at,
      },
    ],
    { session },
  );
  if (event === undefined) throw new Error('Event was not created');
  return createJob(
    {
      type: 'event.dispatch',
      orgId: order.orgId,
      payload: { orgId: order.orgId.toString(), eventId: event._id.toString() },
      secret: sealedToken,
    },
    session,
  );
}

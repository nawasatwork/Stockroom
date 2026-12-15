// The `event.dispatch` job: turns one event into the jobs that tell people about it
// (ADR 0023). Each follow-up has a key made from the event, so a dispatch that runs twice
// creates nothing new.
import { Types } from 'mongoose';
import { z } from 'zod';
import type { Jobs } from '../jobs/jobs.service.ts';
import { PermanentJobError, type JobHandler } from '../jobs/runner.ts';
import type { OrderEmailKind } from '../mail/email-jobs.ts';
import { OrderModel } from '../orders/order.model.ts';
import { EventModel, type OrderEventData, type OrderEventType } from './event.model.ts';

const dispatchJobSchema = z.object({ orgId: z.string(), eventId: z.string() });
export type DispatchJob = z.infer<typeof dispatchJobSchema>;

/** Eight attempts over about 20 minutes. It only touches our own database. */
export const DISPATCH_RETRY_DELAYS_MS = [10, 20, 40, 80, 160, 320, 600].map((s) => s * 1000);

/** Null: the customer hears nothing about it. */
const EMAIL_FOR: Record<OrderEventType, OrderEmailKind | null> = {
  'order.created': 'order-received',
  'order.paid': 'order-paid',
  'order.fulfilled': null,
  'order.cancelled': 'order-cancelled',
  'order.refunded': 'order-refunded',
};

export function createDispatchHandler({ jobs }: { jobs: Jobs }): JobHandler {
  return {
    retryDelaysMs: DISPATCH_RETRY_DELAYS_MS,
    async run(payload, { secret }) {
      const parsed = dispatchJobSchema.safeParse(payload);
      if (!parsed.success) throw new PermanentJobError('Not a dispatch this version knows');
      const { eventId } = parsed.data;
      const orgId = new Types.ObjectId(parsed.data.orgId);
      const event = await EventModel.findOne({ orgId, _id: eventId });
      if (event === null) throw new PermanentJobError('No such event');
      const { order } = event.data as OrderEventData;

      const kind = EMAIL_FOR[event.type];
      if (kind !== null && (await hasCustomerEmail(orgId, order.id))) {
        await jobs.add({
          type: 'email.send',
          key: `email:${eventId}`,
          orgId,
          payload: { kind, orgId: orgId.toString(), orderId: order.id },
          // Still encrypted. This job's own copy is erased when it finishes.
          secret,
        });
      }
    },
  };
}

/** Staff may enter an order without an email address. */
async function hasCustomerEmail(orgId: Types.ObjectId, orderId: string): Promise<boolean> {
  const order = await OrderModel.findOne({ orgId, _id: orderId }, { customer: 1 }).lean();
  return order?.customer.email != null;
}

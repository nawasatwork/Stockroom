// Live updates (M4, ADR 0025): what the API says on GET /api/orgs/:orgId/stream. Each
// message is one server-sent event with JSON in `data`. It says what changed, never the
// data itself: the dashboard asks the normal API for that.
import { z } from 'zod';
import { orderEventTypeSchema } from './webhooks.ts';

/** Streams one person may have open. Opening one more ends the oldest. */
export const MAX_LIVE_STREAMS = 3;

export const liveMessageSchema = z.discriminatedUnion('type', [
  /** First on every stream. Give the id back (DELETE .../stream/:id) when leaving. */
  z.object({ type: z.literal('open'), streamId: z.string() }),
  /** An order is new or has changed. May be repeated. */
  z.object({ type: orderEventTypeSchema, orderId: z.string() }),
  /**
   * Last on a stream the API ends. `renew`: its time is up; connect again at once with
   * `since` and nothing is missed. `replaced`: the same person opened a newer one.
   */
  z.object({
    type: z.literal('end'),
    reason: z.enum(['renew', 'replaced']),
    since: z.number().int(),
  }),
]);
export type LiveMessage = z.infer<typeof liveMessageSchema>;

/** `since`: the value from the last stream's `end` message (milliseconds). */
export const liveQuerySchema = z.object({ since: z.coerce.number().int().min(0).optional() });

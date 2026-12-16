// The `webhook.deliver` job (ADR 0024): one delivery, up to eight attempts over about 28
// hours, each written to the delivery's log. What the shop sees is the delivery; the job
// only makes it happen.
import {
  WEBHOOK_FAILURES_TO_DISABLE,
  WEBHOOK_TEST_TYPE,
  type WebhookDisabledReason,
} from '@stockroom/shared';
import { Types } from 'mongoose';
import { z } from 'zod';
import { getRequestContext } from '../../lib/request-context.ts';
import type { SecretBox } from '../../lib/secret-box.ts';
import { AuditAction } from '../audit/audit.model.ts';
import { audit } from '../audit/audit.service.ts';
import { PermanentJobError, type JobHandler } from '../jobs/runner.ts';
import type { SendResult, WebhookSender } from './sender.ts';
import { signatureHeaders } from './sign.ts';
import {
  WebhookDeliveryModel,
  WebhookEndpointModel,
  type WebhookEndpointDocument,
} from './webhook.model.ts';
import { hostOf } from './webhooks.service.ts';

const deliverJobSchema = z.object({ orgId: z.string(), deliveryId: z.string() });
export type DeliverJob = z.infer<typeof deliverJobSchema>;

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/** The spec's example schedule, as far as about a day (the runner adds jitter). */
export const WEBHOOK_RETRY_DELAYS_MS = [
  5 * SECOND,
  5 * MINUTE,
  30 * MINUTE,
  2 * HOUR,
  5 * HOUR,
  10 * HOUR,
  10 * HOUR,
] as const;

/** Sending the same delivery again and again must not grow its log without end. */
const ATTEMPTS_KEPT = 24;

/** We couldn't even try: nothing the receiver did, so it doesn't count against it. */
class NotSentError extends PermanentJobError {}

/** 410: the receiver says it wants no more (Standard Webhooks, "Delivery success"). */
class GoneError extends PermanentJobError {}

export function createDeliverHandler({
  sender,
  secretBox,
}: {
  sender: WebhookSender;
  secretBox: SecretBox | null;
}): JobHandler {
  /** The current secret, and the replaced one while it is still valid. */
  function secretsOf(endpoint: WebhookEndpointDocument, now: Date): string[] {
    if (secretBox === null) throw new NotSentError('Encryption is off');
    const { previousSecret, previousSecretUntil } = endpoint;
    const sealed = [endpoint.secret];
    if (previousSecret != null && previousSecretUntil != null && previousSecretUntil > now) {
      sealed.push(previousSecret);
    }
    const place = { orgId: endpoint.orgId.toString(), field: 'webhook.secret' } as const;
    try {
      return sealed.map((value) => secretBox.open(value, place));
    } catch (error) {
      throw new NotSentError('The signing secret can’t be read', { cause: error });
    }
  }

  return {
    retryDelaysMs: WEBHOOK_RETRY_DELAYS_MS,

    async run(payload, { attempt }) {
      const parsed = deliverJobSchema.safeParse(payload);
      if (!parsed.success) throw new PermanentJobError('Not a delivery this version knows');
      const orgId = new Types.ObjectId(parsed.data.orgId);
      const pending = { orgId, _id: parsed.data.deliveryId, status: 'pending' as const };
      const delivery = await WebhookDeliveryModel.findOne(pending);
      // Deleted with its endpoint, or already delivered by a worker that died before saying so.
      if (delivery === null) return;

      const endpointFilter = { orgId, _id: delivery.endpointId };
      const endpoint = await WebhookEndpointModel.findOne(endpointFilter);
      if (endpoint === null) return;
      if (!endpoint.enabled)
        throw new NotSentError('The endpoint is turned off', { notOurs: true });

      const at = new Date();
      const { messageId: id, body, type } = delivery;
      const headers = signatureHeaders(secretsOf(endpoint, at), { id, body, at });
      const result = await sender.send(endpoint.url, body, headers);
      const delivered = isSuccess(result);
      const delay = type === WEBHOOK_TEST_TYPE ? undefined : WEBHOOK_RETRY_DELAYS_MS[attempt - 1];
      const retry = !delivered && result.statusCode !== 410 && delay !== undefined;

      await WebhookDeliveryModel.updateOne(pending, {
        $set: {
          ...(delivered ? { status: 'delivered' } : {}),
          nextAttemptAt: retry ? new Date(Date.now() + delay) : null,
        },
        $push: { attempts: { $each: [{ at, ...result }], $slice: -ATTEMPTS_KEPT } },
      });
      getRequestContext()?.log.info(
        {
          webhook: {
            deliveryId: delivery._id.toString(),
            host: hostOf(endpoint.url),
            statusCode: result.statusCode,
            error: result.error,
            durationMs: result.durationMs,
          },
        },
        delivered ? 'Webhook delivered' : 'Webhook not delivered',
      );

      if (delivered) {
        await WebhookEndpointModel.updateOne(
          { ...endpointFilter, failuresInARow: { $gt: 0 } },
          { $set: { failuresInARow: 0 } },
        );
        return;
      }
      const why = result.error ?? `The endpoint answered ${String(result.statusCode)}`;
      if (result.statusCode === 410) throw new GoneError(why, { notOurs: true });
      // A test event is tried once: someone is looking at the page.
      if (!retry) throw new PermanentJobError(why, { notOurs: true });
      throw new Error(why);
    },

    async onDead(payload, { error }) {
      const parsed = deliverJobSchema.safeParse(payload);
      if (!parsed.success) return;
      const orgId = new Types.ObjectId(parsed.data.orgId);
      const delivery = await WebhookDeliveryModel.findOneAndUpdate(
        { orgId, _id: parsed.data.deliveryId, status: 'pending' },
        {
          $set: { status: 'dead', nextAttemptAt: null },
          ...(error instanceof NotSentError
            ? { $push: { attempts: { $each: [notSent(error)], $slice: -ATTEMPTS_KEPT } } }
            : {}),
        },
      );
      // Null: a second run of this, after a crash. The failure was counted the first time.
      if (delivery === null) return;

      const endpointId = delivery.endpointId;
      if (error instanceof GoneError) {
        await disable(orgId, endpointId, 'gone');
        return;
      }
      // No error: our worker died. Not the receiver's fault either.
      if (error === null || error instanceof NotSentError) return;
      if (delivery.type === WEBHOOK_TEST_TYPE) return;
      const endpoint = await WebhookEndpointModel.findOneAndUpdate(
        { orgId, _id: endpointId, enabled: true },
        { $inc: { failuresInARow: 1 } },
        { returnDocument: 'after' },
      );
      if (endpoint !== null && endpoint.failuresInARow >= WEBHOOK_FAILURES_TO_DISABLE) {
        await disable(orgId, endpointId, 'failures');
      }
    },
  };
}

const isSuccess = ({ statusCode }: SendResult): boolean =>
  statusCode !== null && statusCode >= 200 && statusCode < 300;

const notSent = (error: Error) => ({
  at: new Date(),
  durationMs: 0,
  statusCode: null,
  error: error.message,
  response: '',
});

/** By the system, so the audit event has no actor. Says so once. */
async function disable(
  orgId: Types.ObjectId,
  endpointId: Types.ObjectId,
  reason: WebhookDisabledReason,
): Promise<void> {
  const endpoint = await WebhookEndpointModel.findOneAndUpdate(
    { orgId, _id: endpointId, enabled: true },
    { $set: { enabled: false, disabledReason: reason } },
  );
  if (endpoint === null) return;
  await audit({
    action: AuditAction.WEBHOOK_DISABLED,
    orgId,
    targetType: 'webhook',
    targetId: endpointId.toString(),
    meta: { host: hostOf(endpoint.url), reason },
  });
}

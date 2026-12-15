// A shop's webhook endpoints and their deliveries (ADR 0024). Everything here runs inside
// the shop's tenant context, for owners and admins (the routes check that).
import {
  ErrorCode,
  MAX_WEBHOOK_ENDPOINTS,
  WEBHOOK_SECRET_OVERLAP_HOURS,
  WEBHOOK_TEST_TYPE,
  type CreateWebhookRequest,
  type UpdateWebhookRequest,
  type WebhookDeliveriesQuery,
  type WebhookDeliveriesResponse,
  type WebhookDelivery,
  type WebhookEndpoint,
  type WebhookWithSecret,
} from '@stockroom/shared';
import { Types } from 'mongoose';
import { isDuplicateKey } from '../../db/errors.ts';
import { AppError, notFoundError, serviceUnavailableError } from '../../lib/errors.ts';
import type { SecretBox } from '../../lib/secret-box.ts';
import { AuditAction } from '../audit/audit.model.ts';
import { audit } from '../audit/audit.service.ts';
import type { EventDocument } from '../events/event.model.ts';
import type { JobRef, Jobs } from '../jobs/jobs.service.ts';
import { inTransaction, lockOrg } from '../orgs/orgs.service.ts';
import type { WebhookSender } from './sender.ts';
import { newWebhookSecret } from './sign.ts';
import {
  WebhookDeliveryModel,
  WebhookEndpointModel,
  type WebhookDeliveryDocument,
  type WebhookEndpointDocument,
} from './webhook.model.ts';

/** The member making the change. */
export interface WebhookActor {
  orgId: Types.ObjectId;
  userId: string;
}

export interface WebhookDependencies {
  jobs: Jobs;
  sender: WebhookSender;
  /** Null when DATA_ENCRYPTION_KEY isn't set: webhooks are off then (ADR 0026 §11). */
  secretBox: SecretBox | null;
}

// ---------------------------------------------------------------------------------------
// Endpoints

export async function listWebhooks(orgId: Types.ObjectId): Promise<WebhookEndpoint[]> {
  const endpoints = await WebhookEndpointModel.find({ orgId }).sort({ _id: 1 });
  return endpoints.map(toEndpointDto);
}

/** Creates an endpoint. Its secret is in this answer and never again. */
export async function createWebhook(
  { orgId, userId }: WebhookActor,
  { url, events }: CreateWebhookRequest,
  { sender, secretBox }: WebhookDependencies,
): Promise<WebhookWithSecret> {
  const secret = newWebhookSecret();
  const sealed = seal(secretBox, orgId, secret);
  await checkUrl(sender, url);
  const endpoint = await inTransaction(async (session) => {
    // One at a time per shop, so two requests can't both be the fifth.
    await lockOrg(orgId, session);
    const count = await WebhookEndpointModel.countDocuments({ orgId }).session(session);
    if (count >= MAX_WEBHOOK_ENDPOINTS) {
      throw new AppError(409, ErrorCode.WEBHOOK_LIMIT, 'Too many webhook endpoints', {
        detail: `A shop can have ${String(MAX_WEBHOOK_ENDPOINTS)} endpoints. Delete one first.`,
      });
    }
    const [created] = await WebhookEndpointModel.create([{ orgId, url, events, secret: sealed }], {
      session,
    });
    if (created === undefined) throw new Error('Endpoint was not created');
    return created;
  });
  await record(AuditAction.WEBHOOK_CREATED, userId, endpoint, { events });
  return { endpoint: toEndpointDto(endpoint), secret };
}

export async function updateWebhook(
  { orgId, userId }: WebhookActor,
  id: string,
  { url, events, enabled }: UpdateWebhookRequest,
  { sender }: WebhookDependencies,
): Promise<WebhookEndpoint> {
  const before = await findEndpoint(orgId, id);
  if (url !== undefined && url !== before.url) await checkUrl(sender, url);
  const endpoint = await WebhookEndpointModel.findOneAndUpdate(
    { orgId, _id: before._id },
    {
      $set: {
        ...(url === undefined ? {} : { url }),
        ...(events === undefined ? {} : { events }),
        ...(enabled === undefined || enabled === before.enabled
          ? {}
          : { enabled, disabledReason: enabled ? null : 'member', failuresInARow: 0 }),
      },
    },
    { returnDocument: 'after' },
  );
  if (endpoint === null) throw noSuchEndpoint();
  // Names only for the URL: it may contain a key of the receiver's.
  await record(AuditAction.WEBHOOK_UPDATED, userId, endpoint, {
    ...(url === undefined || url === before.url ? {} : { urlChanged: true }),
    ...(events === undefined ? {} : { events }),
    ...(enabled === undefined || enabled === before.enabled ? {} : { enabled }),
  });
  return toEndpointDto(endpoint);
}

/** Removes the endpoint and its log. Deliveries still waiting are not sent any more. */
export async function deleteWebhook({ orgId, userId }: WebhookActor, id: string): Promise<void> {
  const endpoint = await findEndpoint(orgId, id);
  await inTransaction(async (session) => {
    await WebhookEndpointModel.deleteOne({ orgId, _id: endpoint._id }, { session });
    await WebhookDeliveryModel.deleteMany({ orgId, endpointId: endpoint._id }, { session });
  });
  await record(AuditAction.WEBHOOK_DELETED, userId, endpoint, {});
}

/**
 * A new secret. The old one keeps signing for a day, so nothing is refused while the
 * receiver changes over. Replacing it twice in a day drops the oldest.
 */
export async function replaceSecret(
  { orgId, userId }: WebhookActor,
  id: string,
  { secretBox }: WebhookDependencies,
  now = new Date(),
): Promise<WebhookWithSecret> {
  const secret = newWebhookSecret();
  const sealed = seal(secretBox, orgId, secret);
  const before = await findEndpoint(orgId, id);
  const endpoint = await WebhookEndpointModel.findOneAndUpdate(
    // Only if nobody else replaced it meanwhile: theirs would be lost without a trace.
    { orgId, _id: before._id, secret: before.secret },
    {
      $set: {
        secret: sealed,
        previousSecret: before.secret,
        previousSecretUntil: new Date(now.getTime() + WEBHOOK_SECRET_OVERLAP_HOURS * 3_600_000),
      },
    },
    { returnDocument: 'after' },
  );
  if (endpoint === null) throw noSuchEndpoint();
  await record(AuditAction.WEBHOOK_SECRET_REPLACED, userId, endpoint, {});
  return { endpoint: toEndpointDto(endpoint), secret };
}

// ---------------------------------------------------------------------------------------
// Deliveries

/**
 * One delivery and its job for each endpoint that wants this event. Called by the dispatch
 * job, perhaps twice: the job's key and the unique index let only the first through.
 */
export async function createDeliveries(event: EventDocument, jobs: Jobs): Promise<void> {
  const { orgId } = event;
  const endpoints = await WebhookEndpointModel.find({ orgId, enabled: true, events: event.type });
  if (endpoints.length === 0) return;
  const body = JSON.stringify({
    type: event.type,
    timestamp: event.createdAt.toISOString(),
    version: event.version,
    shopId: orgId.toString(),
    data: event.data as unknown,
  });
  const eventId = event._id;
  for (const { _id: endpointId } of endpoints) {
    const key = `webhook:${eventId.toString()}:${endpointId.toString()}`;
    const about = { eventId, messageId: `msg_${eventId.toString()}`, type: event.type, body };
    try {
      jobs.ring((await createDelivery({ orgId, endpointId, ...about }, jobs, key)).job);
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
      // Made by an earlier run, whose ring may have been lost with it.
      await jobs.ringByKey(key);
    }
  }
}

/** Sends `webhook.test` once, whether or not the endpoint is subscribed to anything. */
export async function sendTest(
  { orgId }: WebhookActor,
  id: string,
  { jobs, secretBox }: WebhookDependencies,
): Promise<WebhookDelivery> {
  requireBox(secretBox);
  const endpoint = await findEndpoint(orgId, id);
  if (!endpoint.enabled) throw endpointOff();
  const body = JSON.stringify({
    type: WEBHOOK_TEST_TYPE,
    timestamp: new Date().toISOString(),
    version: 1,
    shopId: orgId.toString(),
    data: { message: 'A test event from Stockroom. Nothing happened in your shop.' },
  });
  const messageId = `msg_${new Types.ObjectId().toString()}`;
  const { delivery, job } = await createDelivery(
    { orgId, endpointId: endpoint._id, messageId, type: WEBHOOK_TEST_TYPE, body },
    jobs,
  );
  jobs.ring(job);
  return toDeliveryDto(delivery);
}

/** A finished delivery once more, from the first attempt, with the same id and body. */
export async function sendAgain(
  { orgId }: WebhookActor,
  id: string,
  deliveryId: string,
  { jobs, secretBox }: WebhookDependencies,
): Promise<WebhookDelivery> {
  requireBox(secretBox);
  const endpoint = await findEndpoint(orgId, id);
  if (!endpoint.enabled) throw endpointOff();
  const filter = { orgId, endpointId: endpoint._id, _id: idOf(deliveryId, 'No such delivery.') };
  const { delivery, job } = await inTransaction(async (session) => {
    const updated = await WebhookDeliveryModel.findOneAndUpdate(
      { ...filter, status: { $ne: 'pending' } },
      { $set: { status: 'pending', nextAttemptAt: new Date() } },
      { returnDocument: 'after', session },
    );
    if (updated === null) {
      const exists = await WebhookDeliveryModel.exists(filter).session(session);
      if (exists === null) throw notFoundError('No such delivery.');
      throw new AppError(409, ErrorCode.DELIVERY_PENDING, 'Delivery in progress', {
        detail: 'This delivery is still being tried. Wait until it has finished.',
      });
    }
    return { delivery: updated, job: await jobs.create(deliverJob(updated), session) };
  });
  jobs.ring(job);
  return toDeliveryDto(delivery);
}

export async function listDeliveries(
  orgId: Types.ObjectId,
  id: string,
  { status, before, limit }: WebhookDeliveriesQuery,
): Promise<WebhookDeliveriesResponse> {
  const endpoint = await findEndpoint(orgId, id);
  const rows = await WebhookDeliveryModel.find({
    orgId,
    endpointId: endpoint._id,
    ...(status === undefined ? {} : { status }),
    ...(before === undefined ? {} : { _id: { $lt: new Types.ObjectId(before) } }),
  })
    .sort({ _id: -1 })
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  return {
    deliveries: page.map(toDeliveryDto),
    nextCursor: rows.length > limit ? (page.at(-1)?._id.toString() ?? null) : null,
  };
}

// ---------------------------------------------------------------------------------------

interface NewDelivery {
  orgId: Types.ObjectId;
  endpointId: Types.ObjectId;
  eventId?: Types.ObjectId;
  messageId: string;
  type: string;
  body: string;
}

/** The delivery and the job that makes it, together or not at all. */
function createDelivery(
  fields: NewDelivery,
  jobs: Jobs,
  key?: string,
): Promise<{ delivery: WebhookDeliveryDocument; job: JobRef }> {
  return inTransaction(async (session) => {
    const now = new Date();
    const [delivery] = await WebhookDeliveryModel.create(
      [{ ...fields, createdAt: now, nextAttemptAt: now }],
      { session },
    );
    if (delivery === undefined) throw new Error('Delivery was not created');
    const spec = { ...deliverJob(delivery), ...(key === undefined ? {} : { key }) };
    return { delivery, job: await jobs.create(spec, session) };
  });
}

function deliverJob({ orgId, _id }: WebhookDeliveryDocument) {
  return {
    type: 'webhook.deliver' as const,
    orgId,
    payload: { orgId: orgId.toString(), deliveryId: _id.toString() },
  };
}

async function findEndpoint(orgId: Types.ObjectId, id: string): Promise<WebhookEndpointDocument> {
  const endpoint = await WebhookEndpointModel.findOne({ orgId, _id: idOf(id, NO_ENDPOINT) });
  if (endpoint === null) throw noSuchEndpoint();
  return endpoint;
}

const NO_ENDPOINT = 'No such webhook endpoint.';
const noSuchEndpoint = () => notFoundError(NO_ENDPOINT);

function idOf(value: string, notFound: string): Types.ObjectId {
  if (!Types.ObjectId.isValid(value)) throw notFoundError(notFound);
  return new Types.ObjectId(value);
}

function endpointOff(): AppError {
  return new AppError(409, ErrorCode.WEBHOOK_DISABLED, 'Webhook endpoint is off', {
    detail: 'Turn the endpoint on first.',
  });
}

function requireBox(secretBox: SecretBox | null): SecretBox {
  if (secretBox !== null) return secretBox;
  throw serviceUnavailableError('Webhooks are not set up on this server.');
}

function seal(secretBox: SecretBox | null, orgId: Types.ObjectId, secret: string): string {
  return requireBox(secretBox).seal(secret, { orgId: orgId.toString(), field: 'webhook.secret' });
}

async function checkUrl(sender: WebhookSender, url: string): Promise<void> {
  const problem = await sender.problemWith(url);
  if (problem === null) return;
  throw new AppError(400, ErrorCode.VALIDATION_FAILED, 'Invalid request', {
    detail: problem,
    errors: [{ path: 'url', message: problem }],
  });
}

function record(
  action: AuditAction,
  userId: string,
  endpoint: WebhookEndpointDocument,
  meta: Record<string, unknown>,
): Promise<void> {
  return audit({
    action,
    orgId: endpoint.orgId,
    actorUserId: userId,
    targetType: 'webhook',
    targetId: endpoint._id.toString(),
    meta: { host: hostOf(endpoint.url), ...meta },
  });
}

/** All that logs and the audit log show of a URL: the rest may hold the receiver's key. */
export function hostOf(url: string): string {
  return new URL(url).host;
}

function toEndpointDto(endpoint: WebhookEndpointDocument): WebhookEndpoint {
  const until = endpoint.previousSecretUntil;
  return {
    id: endpoint._id.toString(),
    url: endpoint.url,
    events: [...endpoint.events],
    enabled: endpoint.enabled,
    disabledReason: endpoint.disabledReason ?? null,
    previousSecretUntil: until != null && until > new Date() ? until.toISOString() : null,
    createdAt: endpoint.createdAt.toISOString(),
  };
}

function toDeliveryDto(delivery: WebhookDeliveryDocument): WebhookDelivery {
  return {
    id: delivery._id.toString(),
    messageId: delivery.messageId,
    type: delivery.type,
    status: delivery.status,
    attempts: delivery.attempts.map((attempt) => ({
      at: attempt.at.toISOString(),
      durationMs: attempt.durationMs,
      statusCode: attempt.statusCode ?? null,
      error: attempt.error ?? null,
      response: attempt.response,
    })),
    nextAttemptAt: delivery.nextAttemptAt?.toISOString() ?? null,
    body: delivery.body,
    createdAt: delivery.createdAt.toISOString(),
  };
}

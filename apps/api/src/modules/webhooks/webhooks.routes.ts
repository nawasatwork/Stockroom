// HTTP layer for webhook endpoints, under /orgs/:orgId/webhooks (ADR 0024). Mounted on the
// org router: membership and the tenant context are checked before these run. Owners and
// admins only, reading included: an endpoint's URL may contain a key.
import {
  createWebhookRequestSchema,
  updateWebhookRequestSchema,
  webhookDeliveriesQuerySchema,
  type WebhookDeliveriesResponse,
  type WebhookDelivery,
  type WebhookEndpoint,
  type WebhooksResponse,
  type WebhookWithSecret,
} from '@stockroom/shared';
import type { Request, Router } from 'express';
import { requireRole } from '../orgs/org-access.ts';
import { HOUR, limitByIp, type Policy } from '../rate-limit/rate-limit.ts';
import type { RateLimitStore } from '../rate-limit/store.ts';
import {
  createWebhook,
  deleteWebhook,
  listDeliveries,
  listWebhooks,
  replaceSecret,
  sendAgain,
  sendTest,
  updateWebhook,
  type WebhookDependencies,
} from './webhooks.service.ts';

/** Everything that makes our server call, or look up, an address someone typed. */
export const WEBHOOK_CALL_LIMIT = {
  name: 'webhook-call-ip',
  limit: 60,
  windowMs: HOUR,
} as const satisfies Policy;

export function webhookRoutes(
  org: Router,
  rateLimitStore: RateLimitStore,
  dependencies: WebhookDependencies,
): void {
  const limited = limitByIp(rateLimitStore, WEBHOOK_CALL_LIMIT);
  const access = (req: Request) => requireRole(req, 'owner', 'admin');

  org.get('/webhooks', async (req, res) => {
    const { orgId } = access(req);
    res.json({
      available: dependencies.secretBox !== null,
      endpoints: await listWebhooks(orgId),
    } satisfies WebhooksResponse);
  });

  org.post('/webhooks', limited, async (req, res) => {
    const actor = access(req);
    const input = createWebhookRequestSchema.parse(req.body);
    const created = await createWebhook(actor, input, dependencies);
    res.status(201).json(created satisfies WebhookWithSecret);
  });

  org.patch('/webhooks/:webhookId', limited, async (req, res) => {
    const actor = access(req);
    const changes = updateWebhookRequestSchema.parse(req.body);
    const updated = await updateWebhook(actor, param(req, 'webhookId'), changes, dependencies);
    res.json(updated satisfies WebhookEndpoint);
  });

  org.delete('/webhooks/:webhookId', async (req, res) => {
    await deleteWebhook(access(req), param(req, 'webhookId'));
    res.status(204).end();
  });

  org.post('/webhooks/:webhookId/secret', async (req, res) => {
    const replaced = await replaceSecret(access(req), param(req, 'webhookId'), dependencies);
    res.json(replaced satisfies WebhookWithSecret);
  });

  // 202: the delivery is on its way; its result is in the log.
  org.post('/webhooks/:webhookId/test', limited, async (req, res) => {
    const delivery = await sendTest(access(req), param(req, 'webhookId'), dependencies);
    res.status(202).json(delivery satisfies WebhookDelivery);
  });

  org.get('/webhooks/:webhookId/deliveries', async (req, res) => {
    const { orgId } = access(req);
    const query = webhookDeliveriesQuerySchema.parse(req.query);
    const page = await listDeliveries(orgId, param(req, 'webhookId'), query);
    res.json(page satisfies WebhookDeliveriesResponse);
  });

  org.post('/webhooks/:webhookId/deliveries/:deliveryId/again', limited, async (req, res) => {
    const delivery = await sendAgain(
      access(req),
      param(req, 'webhookId'),
      param(req, 'deliveryId'),
      dependencies,
    );
    res.status(202).json(delivery satisfies WebhookDelivery);
  });
}

/** Express 5 types params as string | string[]; named params are always one string. */
function param(req: Request, name: string): string {
  const value = req.params[name];
  return typeof value === 'string' ? value : '';
}

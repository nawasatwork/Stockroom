// HTTP layer for managing API keys, under /orgs/:orgId/api-keys (ADR 0027). Mounted on the
// org router: membership and the tenant context are checked before these run. Owners and
// admins only. Using a key is another matter: see modules/public-api.
import {
  createApiKeyRequestSchema,
  type ApiKeysResponse,
  type ApiKeyWithSecret,
} from '@stockroom/shared';
import type { Request, Router } from 'express';
import { requireRole } from '../orgs/org-access.ts';
import { HOUR, limitByIp, type Policy } from '../rate-limit/rate-limit.ts';
import type { RateLimitStore } from '../rate-limit/store.ts';
import { createApiKey, listApiKeys, revokeApiKey } from './api-keys.service.ts';

/** Revoked keys are kept, so making and revoking in a loop would fill the database. */
export const CREATE_API_KEY_LIMIT = {
  name: 'api-key-create-ip',
  limit: 30,
  windowMs: HOUR,
} as const satisfies Policy;

export function apiKeyRoutes(org: Router, rateLimitStore: RateLimitStore): void {
  const access = (req: Request) => requireRole(req, 'owner', 'admin');

  org.get('/api-keys', async (req, res) => {
    const { orgId } = access(req);
    res.json({ keys: await listApiKeys(orgId) } satisfies ApiKeysResponse);
  });

  org.post('/api-keys', limitByIp(rateLimitStore, CREATE_API_KEY_LIMIT), async (req, res) => {
    const actor = access(req);
    const input = createApiKeyRequestSchema.parse(req.body);
    res.status(201).json((await createApiKey(actor, input)) satisfies ApiKeyWithSecret);
  });

  org.delete('/api-keys/:keyId', async (req, res) => {
    await revokeApiKey(access(req), req.params.keyId);
    res.status(204).end();
  });
}

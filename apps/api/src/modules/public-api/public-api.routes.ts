// Puts the public API's route list (v1.ts) on a router, behind the API key gate.
import { Router } from 'express';
import type { RateLimitStore } from '../rate-limit/store.ts';
import { apiKeyAccess, apiOrgId, requireScope } from './api-auth.ts';
import { V1_ROUTES, type V1Dependencies } from './v1.ts';

export function publicApiRouter(
  rateLimitStore: RateLimitStore,
  dependencies: V1Dependencies,
): Router {
  const v1 = Router();
  // First, also for addresses that don't exist: without a key there is nothing to learn here.
  v1.use(apiKeyAccess(rateLimitStore));

  for (const route of V1_ROUTES) {
    v1[route.method](route.path, requireScope(route.scope), async (req, res) => {
      const answer = await route.handle(apiOrgId(req), req, dependencies);
      const checked = route.response.safeParse(answer);
      // Our mistake, not the caller's: without this it would be reported as a 400.
      if (!checked.success) {
        throw new Error(`The answer of ${route.path} doesn't fit its schema`, {
          cause: checked.error,
        });
      }
      res.json(checked.data);
    });
  }

  return Router().use('/v1', v1);
}

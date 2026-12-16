// Puts the public API's route list (v1.ts) on a router, behind the API key gate.
import { Router } from 'express';
import type { z } from 'zod';
import type { RateLimitStore } from '../rate-limit/store.ts';
import { apiActor, apiKeyAccess, requireScope } from './api-auth.ts';
import { once } from './idempotency.ts';
import { openApiDocument } from './openapi.ts';
import { V1_ROUTES, type V1Dependencies, type V1Route } from './v1.ts';

export function publicApiRouter(
  rateLimitStore: RateLimitStore,
  dependencies: V1Dependencies,
): Router {
  const v1 = Router();

  // The documentation needs no key. It is the same for everyone and costs no database call.
  v1.get('/openapi.json', (_req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json(openApiDocument());
  });

  // Before the routes, also for addresses that don't exist: without a key there is nothing
  // to learn here.
  v1.use(apiKeyAccess(rateLimitStore));

  for (const route of V1_ROUTES) {
    v1[route.method](route.path, requireScope(route.scope), async (req, res) => {
      const actor = apiActor(req);
      const input = {
        ...dependencies,
        actor,
        req,
        once: <T>(answerOf: (result: T) => unknown, work: Parameters<typeof once<T>>[3]) =>
          // Checked before it is stored: a wrong answer undoes the change it describes.
          once<T>(req, actor.orgId, (result) => fitting(route, answerOf(result)), work),
      };
      res.status(route.status ?? 200);
      if (route.idempotent === true) {
        const { body, replayed } = await route.handle(input);
        if (replayed) res.setHeader('Idempotency-Replayed', 'true');
        res.type('application/json').send(body);
        return;
      }
      res.json(fitting(route, await route.handle(input)));
    });
  }

  return Router().use('/v1', v1);
}

/** The answer cut down to its published shape. */
function fitting(route: V1Route, answer: unknown): z.output<V1Route['response']> {
  const checked = route.response.safeParse(answer);
  // Our mistake, not the caller's: a ZodError would be reported as a 400.
  if (!checked.success) {
    throw new Error(`The answer of ${route.path} doesn't fit its schema`, {
      cause: checked.error,
    });
  }
  return checked.data;
}

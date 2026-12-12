// The public shop's HTTP layer: /api/shop/:slug/... with no sign-in (M2 design note).
//
// - No authentication: the shop comes from the slug, and each handler enters that shop's
//   tenant context (ADR 0012) before reading its data.
// - CSRF: the dashboard calls these same-origin. A request from elsewhere without cookies
//   passes the CSRF check by design (ADR 0010), so the rate limits are the guard here.
import {
  customerOrderLookupSchema,
  shopProductsQuerySchema,
  type CheckoutResponse,
  type CustomerOrder,
  type Shop,
  type ShopProductsResponse,
} from '@stockroom/shared';
import { Router } from 'express';
import { withTenant } from '../../lib/tenant-context.ts';
import type { ObjectStorage } from '../../lib/storage.ts';
import { limitByIp, MINUTE, type Policy } from '../rate-limit/rate-limit.ts';
import type { RateLimitStore } from '../rate-limit/store.ts';
import {
  checkout,
  findShop,
  getCustomerOrder,
  listShopProducts,
  toShopDto,
} from './shop.service.ts';

export const SHOP_LIMITS = {
  /** Browsing: generous, only stops a client hammering the database. */
  browse: { name: 'shop-ip', limit: 120, windowMs: MINUTE },
  /** Each checkout holds stock for 30 minutes; a person places a few, a bot many. */
  checkout: { name: 'checkout-ip', limit: 10, windowMs: 10 * MINUTE },
} as const satisfies Record<string, Policy>;

export interface ShopRouterDependencies {
  rateLimitStore: RateLimitStore;
  /** Signs product image URLs (ADR 0018); null when storage is off. */
  storage: ObjectStorage | null;
}

export function shopRouter({ rateLimitStore, storage }: ShopRouterDependencies): Router {
  const router = Router();
  const shop = Router({ mergeParams: true });

  shop.get('/', async (req, res) => {
    const org = await findShop(slugOf(req.params));
    res.json(toShopDto(org) satisfies Shop);
  });

  shop.get('/products', async (req, res) => {
    const org = await findShop(slugOf(req.params));
    const query = shopProductsQuerySchema.parse(req.query);
    const page = await withTenant(org._id, () => listShopProducts(org, query, storage));
    res.json(page satisfies ShopProductsResponse);
  });

  shop.post('/checkout', limitByIp(rateLimitStore, SHOP_LIMITS.checkout), async (req, res) => {
    const org = await findShop(slugOf(req.params));
    const placed = await withTenant(org._id, () => checkout(org, req.body));
    res.status(201).json(placed satisfies CheckoutResponse);
  });

  // A read, but the token goes in the body: paths are logged (here and by the host), and
  // the token is the only key to the customer's order.
  shop.post('/orders/lookup', async (req, res) => {
    const org = await findShop(slugOf(req.params), { includeClosed: true });
    const { token } = customerOrderLookupSchema.parse(req.body);
    const order = await withTenant(org._id, () => getCustomerOrder(org, token));
    res.json(order satisfies CustomerOrder);
  });

  router.use('/shop/:slug', limitByIp(rateLimitStore, SHOP_LIMITS.browse), shop);
  return router;
}

function slugOf(params: Record<string, string | string[] | undefined>): string {
  const slug = params.slug;
  return typeof slug === 'string' ? slug : '';
}

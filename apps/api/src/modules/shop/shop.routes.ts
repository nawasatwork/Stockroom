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
import { Router, type Request } from 'express';
import { withTenant } from '../../lib/tenant-context.ts';
import type { SecretBox } from '../../lib/secret-box.ts';
import type { ObjectStorage } from '../../lib/storage.ts';
import type { PaymentProvider } from '../payments/provider.ts';
import { simulatedPaymentRoutes } from '../payments/simulated/simulated.routes.ts';
import type { SimulatedProvider } from '../payments/simulated/simulated-provider.ts';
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
  /** Each checkout holds stock for 40 minutes; a person places a few, a bot many. */
  checkout: { name: 'checkout-ip', limit: 10, windowMs: 10 * MINUTE },
} as const satisfies Record<string, Policy>;

export interface ShopRouterDependencies {
  rateLimitStore: RateLimitStore;
  /** Signs product image URLs (ADR 0018); null when storage is off. */
  storage: ObjectStorage | null;
  /** Online payment at checkout (ADR 0019); null when payments are off. */
  paymentProvider?: PaymentProvider | null;
  /** Encrypts the customer's link for their email (ADR 0026); null when that is off. */
  secretBox?: SecretBox | null;
  /** The dashboard's origin: where the payment page sends the customer back. */
  appOrigin: string;
}

export function shopRouter({
  rateLimitStore,
  storage,
  paymentProvider = null,
  secretBox = null,
  appOrigin,
}: ShopRouterDependencies): Router {
  const router = Router();
  const shop = Router({ mergeParams: true });
  const payments = paymentProvider === null ? null : { provider: paymentProvider, appOrigin };

  shop.get('/', async (req, res) => {
    const org = await findShop(slugOf(req));
    res.json(toShopDto(org, paymentProvider) satisfies Shop);
  });

  shop.get('/products', async (req, res) => {
    const org = await findShop(slugOf(req));
    const query = shopProductsQuerySchema.parse(req.query);
    const page = await withTenant(org._id, () => listShopProducts(org, query, storage));
    res.json(page satisfies ShopProductsResponse);
  });

  shop.post('/checkout', limitByIp(rateLimitStore, SHOP_LIMITS.checkout), async (req, res) => {
    const org = await findShop(slugOf(req));
    const placed = await withTenant(org._id, () => checkout(org, req.body, payments, secretBox));
    res.status(201).json(placed satisfies CheckoutResponse);
  });

  // A read, but the token goes in the body: paths are logged (here and by the host), and
  // the token is the only key to the customer's order.
  shop.post('/orders/lookup', async (req, res) => {
    const org = await findShop(slugOf(req), { includeClosed: true });
    const { token } = customerOrderLookupSchema.parse(req.body);
    const order = await withTenant(org._id, () => getCustomerOrder(org, token, paymentProvider));
    res.json(order satisfies CustomerOrder);
  });

  if (paymentProvider?.name === 'simulated') {
    simulatedPaymentRoutes(shop, {
      provider: paymentProvider as SimulatedProvider,
      rateLimitStore,
      findShop: (req) => findShop(slugOf(req), { includeClosed: true }),
    });
  }

  router.use('/shop/:slug', limitByIp(rateLimitStore, SHOP_LIMITS.browse), shop);
  return router;
}

function slugOf(req: Request): string {
  const slug = req.params.slug;
  return typeof slug === 'string' ? slug : '';
}

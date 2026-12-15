// The public shop (M2 design note, "Public shop"): what anyone can see and do without
// signing in. Everything here works on top of the catalogue and orders services; it only
// decides what a customer may see and adds the checkout's abuse limits.
//
// Tenant context: the shop is found by its slug (organisations are global, ADR 0012), and
// the functions that read shop data run inside withTenant for that shop (the routes do it).
import {
  ErrorCode,
  MAX_PENDING_CHECKOUTS,
  availabilityOf,
  checkoutRequestSchema,
  maskEmail,
  type CheckoutResponse,
  type CustomerOrder,
  type CustomerPayment,
  type Order,
  type Product,
  type Shop,
  type ShopProduct,
  type ShopProductsQuery,
  type ShopProductsResponse,
} from '@stockroom/shared';
import { AppError, notFoundError } from '../../lib/errors.ts';
import type { SecretBox } from '../../lib/secret-box.ts';
import { generateToken, hashToken } from '../../lib/secure-token.ts';
import type { ObjectStorage } from '../../lib/storage.ts';
import { listProducts } from '../catalogue/catalogue.service.ts';
import { OrderModel } from '../orders/order.model.ts';
import { placeOrder, releaseExpiredHolds, toOrderDto } from '../orders/orders.service.ts';
import { OrganisationModel, type OrganisationDocument } from '../orgs/organisation.model.ts';
import { openCheckout } from '../payments/payments.service.ts';
import type { PaymentProvider } from '../payments/provider.ts';

/**
 * The shop at `slug`. A closed shop and one that doesn't exist get the same 404, so a
 * closed shop can't be told apart from a typo. `includeClosed` is for a customer's order
 * page: an order placed while the shop was open stays visible to its customer.
 */
export async function findShop(
  slug: string,
  { includeClosed = false } = {},
): Promise<OrganisationDocument> {
  const org = await OrganisationModel.findOne({
    slug: slug.toLowerCase(),
    ...(includeClosed ? {} : { shopOpen: true }),
  });
  if (org === null) throw notFoundError('No such shop.');
  return org;
}

export function toShopDto(org: OrganisationDocument, provider: PaymentProvider | null): Shop {
  return {
    name: org.name,
    slug: org.slug,
    currency: org.currency,
    payments: provider === null ? null : { provider: provider.name },
  };
}

/** Online payment for the checkout: the provider, and the dashboard origin to return to. */
export interface ShopPayments {
  provider: PaymentProvider;
  appOrigin: string;
}

/**
 * Active products by name, with what a customer needs: prices, availability (exact only
 * when low) and image URLs. Expired holds are released first, so an abandoned checkout
 * doesn't show items as sold out.
 */
export async function listShopProducts(
  org: OrganisationDocument,
  { q, cursor, limit }: ShopProductsQuery,
  storage: ObjectStorage | null,
  now = new Date(),
): Promise<ShopProductsResponse> {
  await releaseExpiredHolds(org._id, now);
  const page = await listProducts(
    org._id,
    {
      status: 'active',
      sort: 'name',
      limit,
      ...(q === undefined ? {} : { q }),
      ...(cursor === undefined ? {} : { cursor }),
    },
    storage,
  );
  return { products: page.products.map(toShopProduct), nextCursor: page.nextCursor };
}

function toShopProduct(product: Product): ShopProduct {
  return {
    id: product.id,
    name: product.name,
    description: product.description,
    images: product.images.flatMap((image) =>
      image.url === null ? [] : [{ id: image.id, url: image.url }],
    ),
    variants: product.variants
      .filter((variant) => !variant.archived)
      .map((variant) => ({
        id: variant.id,
        title: variant.title,
        priceMinor: variant.priceMinor,
        availability: availabilityOf(variant.available),
      })),
  };
}

/**
 * Places a checkout order: the same placeOrder as staff orders (active products only, 40
 * minute hold), after the checkout's own limits. With payments on, then opens the payment
 * page (ADR 0021). Returns the customer's private token, once. The order keeps only its
 * hash; the job for the "order received" email holds it encrypted until it is sent.
 */
export async function checkout(
  org: OrganisationDocument,
  /** The request body; parsed here as a CheckoutRequest. */
  input: unknown,
  payments: ShopPayments | null,
  /** Encrypts the token for the email with the link; null: that email has no link. */
  secretBox: SecretBox | null,
  now = new Date(),
): Promise<CheckoutResponse> {
  const { customer, lines } = checkoutRequestSchema.parse(input);

  // Holding stock without paying is the main abuse (design note). Counted before the
  // transaction, so two checkouts at the same moment can both pass: a soft limit, with the
  // per-IP rate limit in front of it. Only holds still running count.
  const pending = await OrderModel.countDocuments({
    orgId: org._id,
    'customer.email': customer.email,
    source: 'checkout',
    status: 'pending',
    holdUntil: { $gt: now },
  });
  if (pending >= MAX_PENDING_CHECKOUTS) {
    throw new AppError(409, ErrorCode.PENDING_ORDER_LIMIT, 'Too many unpaid orders', {
      detail: `This email already has ${String(pending)} orders awaiting payment in this shop. Pay for one, or wait for it to expire.`,
    });
  }

  const token = generateToken();
  const order = await placeOrder(
    org._id,
    {
      customer,
      lines,
      source: 'checkout',
      publicTokenHash: hashToken(token),
      sealedToken:
        secretBox?.seal(token, { orgId: org._id.toString(), field: 'job.order-token' }) ?? null,
    },
    null,
    now,
  );
  if (payments === null) {
    return { token, order: toCustomerOrder(org, order, null, null), payment: null };
  }

  const { url } = await openCheckout({ org, order, ...payments, now });
  const opened: CustomerPayment = { provider: payments.provider.name, status: 'open', url };
  return {
    token,
    order: toCustomerOrder(org, order, payments.provider, opened),
    payment: { url },
  };
}

/** A customer's order by the token from their link; 404 for anything else. */
export async function getCustomerOrder(
  org: OrganisationDocument,
  token: string,
  provider: PaymentProvider | null,
  now = new Date(),
): Promise<CustomerOrder> {
  // So a hold that ran out shows as cancelled, not as still awaiting payment.
  await releaseExpiredHolds(org._id, now);
  const order = await OrderModel.findOne({ orgId: org._id, publicTokenHash: hashToken(token) });
  if (order === null) throw notFoundError('No such order.');
  const payment: CustomerPayment | null =
    order.payment == null
      ? null
      : {
          provider: order.payment.provider,
          status: order.payment.status,
          url: order.payment.status === 'open' ? (order.payment.url ?? null) : null,
        };
  return toCustomerOrder(org, await toOrderDto(order), provider, payment);
}

function toCustomerOrder(
  org: OrganisationDocument,
  order: Order,
  provider: PaymentProvider | null,
  payment: CustomerPayment | null,
): CustomerOrder {
  return {
    shop: toShopDto(org, provider),
    payment,
    number: order.number,
    status: order.status,
    customer: { name: order.customer.name, maskedEmail: maskEmail(order.customer.email ?? '') },
    currency: order.currency,
    lines: order.lines.map(({ name, title, unitPriceMinor, quantity, lineTotalMinor }) => ({
      name,
      title,
      unitPriceMinor,
      quantity,
      lineTotalMinor,
    })),
    totalMinor: order.totalMinor,
    holdUntil: order.holdUntil,
    createdAt: order.createdAt,
  };
}

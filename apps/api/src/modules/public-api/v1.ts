// The public API's routes, version 1 (ADR 0029): one list. The router and the documentation
// are both made from it, so no route can exist without a permission, a description and the
// shape of its answer. The services are the dashboard's own; only this layer is separate.
import {
  ErrorCode,
  v1AdjustStockSchema,
  v1CreateOrderSchema,
  v1CreateProductSchema,
  v1ListSchema,
  v1OrderSchema,
  v1OrdersQuerySchema,
  v1OrderStepSchema,
  v1ProductSchema,
  v1ProductsQuerySchema,
  v1ShopSchema,
  v1UpdateProductSchema,
  v1UpdateVariantSchema,
  v1VariantSchema,
  v1VariantsQuerySchema,
  type ApiScope,
  type OrderStatus,
  type V1Order,
} from '@stockroom/shared';
import type { Request } from 'express';
import type { z } from 'zod';
import { AppError } from '../../lib/errors.ts';
import type { ObjectStorage } from '../../lib/storage.ts';
import {
  adjustStock,
  createProduct,
  findVariantById,
  findVariantBySku,
  getProduct,
  listProducts,
  updateProduct,
  updateVariant,
} from '../catalogue/catalogue.service.ts';
import type { OrderDocument } from '../orders/order.model.ts';
import {
  findCurrentOrder,
  findOrderPage,
  placeOrder,
  transitionOrder,
} from '../orders/orders.service.ts';
import { getOrganisation } from '../orgs/orgs.service.ts';
import type { PaymentProvider } from '../payments/provider.ts';
import type { ApiActor } from './api-auth.ts';
import { once, type OnceResult } from './idempotency.ts';

export interface V1Dependencies {
  /** Signs image addresses; null when storage isn't configured. */
  storage: ObjectStorage | null;
  /** Closes an order's payment page before the order is cancelled (ADR 0021). */
  paymentProvider: PaymentProvider | null;
}

export interface V1Request extends V1Dependencies {
  /** The key that is calling, and its shop. */
  actor: ApiActor;
  req: Request;
  /** For a route with `idempotent`: see idempotency.ts. The answer is checked like others. */
  once: <T>(
    answerOf: (result: T) => unknown,
    work: Parameters<typeof once<T>>[3],
  ) => Promise<OnceResult>;
}

interface RouteBase {
  method: 'get' | 'post' | 'patch';
  /** In Express's form: "/orders/:id". */
  path: string;
  /** Null: any key. */
  scope: ApiScope | null;
  /** One line for the documentation. */
  summary: string;
  /** More, where one line doesn't say it all. */
  description?: string;
  query?: z.ZodObject;
  body?: z.ZodObject;
  /** True if the request makes sense without a body. */
  bodyOptional?: boolean;
  status?: 200 | 201;
  /** What is sent is cut down to this, so no internal field can slip out. */
  response: z.ZodType;
  /** What can go wrong here in particular; what can always go wrong is in openapi.ts. */
  errors?: Partial<Record<404 | 409 | 502, ErrorCode[]>>;
}

/** Either an ordinary route, or one that needs an Idempotency-Key. */
export type V1Route = RouteBase &
  (
    | { idempotent?: false; handle(input: V1Request): Promise<unknown> }
    | { idempotent: true; handle(input: V1Request): Promise<OnceResult> }
  );

export const V1_ROUTES: readonly V1Route[] = [
  {
    method: 'get',
    path: '/shop',
    scope: null,
    summary: 'The shop this key belongs to',
    response: v1ShopSchema,
    async handle({ actor }) {
      const { _id, name, slug, currency, shopOpen } = await getOrganisation(actor.orgId);
      return { id: _id.toString(), name, slug, currency, open: shopOpen };
    },
  },
  {
    method: 'get',
    path: '/products',
    scope: 'products:read',
    summary: 'List products, newest first',
    query: v1ProductsQuerySchema,
    response: v1ListSchema(v1ProductSchema),
    async handle({ actor, req, storage }) {
      const query = v1ProductsQuerySchema.parse(req.query);
      const page = await listProducts(actor.orgId, { ...query, sort: 'newest' }, storage);
      return { data: page.products, nextCursor: page.nextCursor };
    },
  },
  {
    method: 'post',
    path: '/products',
    scope: 'products:write',
    summary: 'Create a product with its first variant',
    description:
      'Sending it twice creates one product: the second time the SKU is taken (`SKU_TAKEN`).',
    body: v1CreateProductSchema,
    status: 201,
    response: v1ProductSchema,
    errors: { 409: [ErrorCode.SKU_TAKEN] },
    handle: ({ actor, req }) => createProduct(actor, v1CreateProductSchema.parse(req.body)),
  },
  {
    method: 'get',
    path: '/products/:id',
    scope: 'products:read',
    summary: 'One product',
    response: v1ProductSchema,
    errors: { 404: [ErrorCode.NOT_FOUND] },
    handle: ({ actor, req, storage }) => getProduct(actor.orgId, idOf(req), storage),
  },
  {
    method: 'patch',
    path: '/products/:id',
    scope: 'products:write',
    summary: "Change a product's name, description or status",
    description: 'Send only what changes.',
    body: v1UpdateProductSchema,
    response: v1ProductSchema,
    errors: { 404: [ErrorCode.NOT_FOUND] },
    handle: ({ actor, req, storage }) =>
      updateProduct(actor, idOf(req), v1UpdateProductSchema.parse(req.body), storage),
  },
  {
    method: 'get',
    path: '/variants',
    scope: 'products:read',
    summary: 'Find a variant by its SKU',
    description: 'A list with one variant, or an empty one.',
    query: v1VariantsQuerySchema,
    response: v1ListSchema(v1VariantSchema),
    async handle({ actor, req }) {
      const { sku } = v1VariantsQuerySchema.parse(req.query);
      const variant = await findVariantBySku(actor.orgId, sku);
      return { data: variant === null ? [] : [variant], nextCursor: null };
    },
  },
  {
    method: 'patch',
    path: '/variants/:id',
    scope: 'products:write',
    summary: "Change a variant's SKU, title or price",
    description:
      'Send only what changes. Orders already placed keep their price. Stock has its own address, because it needs a reason.',
    body: v1UpdateVariantSchema,
    response: v1VariantSchema,
    errors: { 404: [ErrorCode.NOT_FOUND], 409: [ErrorCode.SKU_TAKEN] },
    async handle({ actor, req }) {
      const changes = v1UpdateVariantSchema.parse(req.body);
      const { productId } = await findVariantById(actor.orgId, idOf(req));
      return updateVariant(actor, productId.toString(), idOf(req), changes);
    },
  },
  {
    method: 'post',
    path: '/variants/:id/stock-adjustments',
    scope: 'products:write',
    summary: 'Add or remove stock',
    description:
      "Answers with the variant. Stock that orders hold can't be removed (`INSUFFICIENT_STOCK`).",
    body: v1AdjustStockSchema,
    status: 201,
    response: v1VariantSchema,
    errors: { 404: [ErrorCode.NOT_FOUND], 409: [ErrorCode.INSUFFICIENT_STOCK] },
    idempotent: true,
    handle({ actor, req, once }) {
      const input = v1AdjustStockSchema.parse(req.body);
      return once(
        (variant: unknown) => variant,
        (own) => adjustStock(actor, idOf(req), input, own),
      );
    },
  },
  {
    method: 'get',
    path: '/orders',
    scope: 'orders:read',
    summary: 'List orders, newest first',
    query: v1OrdersQuerySchema,
    response: v1ListSchema(v1OrderSchema),
    async handle({ actor, req }) {
      const { status, cursor, limit } = v1OrdersQuerySchema.parse(req.query);
      const before = cursor === undefined ? undefined : Number(cursor);
      const page = await findOrderPage(actor.orgId, { status, before, limit });
      return {
        data: page.orders.map(toV1Order),
        nextCursor: page.nextCursor === null ? null : String(page.nextCursor),
      };
    },
  },
  {
    method: 'post',
    path: '/orders',
    scope: 'orders:write',
    summary: 'Place an order',
    description:
      'Reserves the stock of every line, or of none (`OUT_OF_STOCK`). The order is pending and holds its stock for 7 days; mark it paid before that.',
    body: v1CreateOrderSchema,
    status: 201,
    response: v1OrderSchema,
    errors: { 409: [ErrorCode.OUT_OF_STOCK] },
    idempotent: true,
    handle({ actor, req, once }) {
      const input = v1CreateOrderSchema.parse(req.body);
      return once(toV1Order, (own) =>
        placeOrder(actor.orgId, { ...input, source: 'api' }, actor, new Date(), own),
      );
    },
  },
  {
    method: 'get',
    path: '/orders/:id',
    scope: 'orders:read',
    summary: 'One order',
    response: v1OrderSchema,
    errors: { 404: [ErrorCode.NOT_FOUND] },
    handle: async ({ actor, req }) => toV1Order(await findCurrentOrder(actor.orgId, idOf(req))),
  },
  orderStep('pay', 'paid', {
    summary: 'Mark an order as paid',
    description:
      'For money that arrived another way, such as a bank transfer. Orders paid online become paid by themselves. The units leave the stock.',
  }),
  orderStep('fulfil', 'fulfilled', {
    summary: 'Mark an order as fulfilled',
    description: 'The goods are on their way. Only a paid order can be fulfilled.',
  }),
  orderStep('cancel', 'cancelled', {
    summary: 'Cancel an order',
    description:
      'Gives the stock back. Only an order that is not paid yet can be cancelled. Refunds are made in the dashboard, by a person.',
    errors: {
      409: [ErrorCode.INVALID_TRANSITION, ErrorCode.PAYMENT_IN_PROGRESS],
      502: [ErrorCode.PAYMENT_PROVIDER_ERROR],
    },
  }),
];

/**
 * One step in an order's life. No Idempotency-Key needed: an order that is already there
 * answers as if it had just arrived, so repeating a request that got no answer is safe.
 */
function orderStep(
  step: string,
  to: OrderStatus,
  words: Pick<RouteBase, 'summary' | 'description' | 'errors'>,
): V1Route {
  return {
    method: 'post',
    path: `/orders/:id/${step}`,
    scope: 'orders:write',
    body: v1OrderStepSchema,
    bodyOptional: true,
    response: v1OrderSchema,
    ...words,
    description: `${words.description ?? ''} Repeating it is safe.`,
    errors: { 404: [ErrorCode.NOT_FOUND], 409: [ErrorCode.INVALID_TRANSITION], ...words.errors },
    async handle({ actor, req, paymentProvider }) {
      const { reason } = v1OrderStepSchema.parse(req.body ?? {});
      const current = () => findCurrentOrder(actor.orgId, idOf(req));
      const before = await current();
      if (before.status === to) return toV1Order(before);
      try {
        // A key has no role. Its permission covers what an admin may do with these steps.
        const caller = { ...actor, role: 'admin' } as const;
        await transitionOrder(caller, idOf(req), { to, reason }, new Date(), paymentProvider);
      } catch (error) {
        if (!(error instanceof AppError) || error.code !== ErrorCode.INVALID_TRANSITION)
          throw error;
        // The same request a moment earlier may have done it.
        const now = await current();
        if (now.status === to) return toV1Order(now);
        throw error;
      }
      return toV1Order(await current());
    },
  };
}

/** Without the history (it names staff) and the payment's details. */
export function toV1Order(order: OrderDocument): V1Order {
  return {
    id: order._id.toString(),
    number: order.number,
    source: order.source,
    status: order.status,
    customer: { name: order.customer.name, email: order.customer.email ?? null },
    currency: order.currency,
    totalMinor: order.totalMinor,
    lines: order.lines.map((line) => ({
      variantId: line.variantId.toString(),
      productId: line.productId.toString(),
      sku: line.sku,
      name: line.name,
      title: line.title,
      unitPriceMinor: line.unitPriceMinor,
      quantity: line.quantity,
      lineTotalMinor: line.lineTotalMinor,
    })),
    placedAt: order.createdAt.toISOString(),
    updatedAt: order.updatedAt.toISOString(),
    holdUntil: order.holdUntil?.toISOString() ?? null,
  };
}

/** Express 5 types params as string | string[]; named params are always one string. */
function idOf(req: Request): string {
  const value = req.params.id;
  return typeof value === 'string' ? value : '';
}

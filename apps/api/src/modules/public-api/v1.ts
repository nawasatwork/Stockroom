// The public API's routes, version 1 (ADR 0029): one list, so that no route can exist
// without saying which permission it needs and what it answers. The services are the
// dashboard's own; only this outer layer is separate.
import {
  v1ListSchema,
  v1OrderSchema,
  v1OrdersQuerySchema,
  v1ProductSchema,
  v1ProductsQuerySchema,
  v1ShopSchema,
  v1VariantSchema,
  v1VariantsQuerySchema,
  type ApiScope,
  type V1Order,
} from '@stockroom/shared';
import type { Request } from 'express';
import type { Types } from 'mongoose';
import type { z } from 'zod';
import type { ObjectStorage } from '../../lib/storage.ts';
import { findVariantBySku, getProduct, listProducts } from '../catalogue/catalogue.service.ts';
import type { OrderDocument } from '../orders/order.model.ts';
import { findCurrentOrder, findOrderPage } from '../orders/orders.service.ts';
import { getOrganisation } from '../orgs/orgs.service.ts';

export interface V1Dependencies {
  /** Signs image addresses; null when storage isn't configured. */
  storage: ObjectStorage | null;
}

export interface V1Route {
  method: 'get';
  path: string;
  /** Null: any key. */
  scope: ApiScope | null;
  /** What is sent is cut down to this, so no internal field can slip out. */
  response: z.ZodType;
  handle(orgId: Types.ObjectId, req: Request, dependencies: V1Dependencies): Promise<unknown>;
}

export const V1_ROUTES: readonly V1Route[] = [
  {
    method: 'get',
    path: '/shop',
    scope: null,
    response: v1ShopSchema,
    async handle(orgId) {
      const { _id, name, slug, currency, shopOpen } = await getOrganisation(orgId);
      return { id: _id.toString(), name, slug, currency, open: shopOpen };
    },
  },
  {
    method: 'get',
    path: '/products',
    scope: 'products:read',
    response: v1ListSchema(v1ProductSchema),
    async handle(orgId, req, { storage }) {
      const query = v1ProductsQuerySchema.parse(req.query);
      const page = await listProducts(orgId, { ...query, sort: 'newest' }, storage);
      return { data: page.products, nextCursor: page.nextCursor };
    },
  },
  {
    method: 'get',
    path: '/products/:id',
    scope: 'products:read',
    response: v1ProductSchema,
    handle: (orgId, req, { storage }) => getProduct(orgId, param(req, 'id'), storage),
  },
  {
    method: 'get',
    path: '/variants',
    scope: 'products:read',
    response: v1ListSchema(v1VariantSchema),
    async handle(orgId, req) {
      const { sku } = v1VariantsQuerySchema.parse(req.query);
      const variant = await findVariantBySku(orgId, sku);
      return { data: variant === null ? [] : [variant], nextCursor: null };
    },
  },
  {
    method: 'get',
    path: '/orders',
    scope: 'orders:read',
    response: v1ListSchema(v1OrderSchema),
    async handle(orgId, req) {
      const { status, cursor, limit } = v1OrdersQuerySchema.parse(req.query);
      const before = cursor === undefined ? undefined : Number(cursor);
      const page = await findOrderPage(orgId, { status, before, limit });
      return {
        data: page.orders.map(toV1Order),
        nextCursor: page.nextCursor === null ? null : String(page.nextCursor),
      };
    },
  },
  {
    method: 'get',
    path: '/orders/:id',
    scope: 'orders:read',
    response: v1OrderSchema,
    handle: async (orgId, req) => toV1Order(await findCurrentOrder(orgId, param(req, 'id'))),
  },
];

/** Without the history (it names staff) and the payment's details. */
function toV1Order(order: OrderDocument): V1Order {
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
function param(req: Request, name: string): string {
  const value = req.params[name];
  return typeof value === 'string' ? value : '';
}

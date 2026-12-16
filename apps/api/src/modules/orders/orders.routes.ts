// HTTP layer for staff orders, under /orgs/:orgId (M2 design note, "API"). Mounted on the
// org router: membership and the tenant context (ADR 0012) are checked before these run.
// The public checkout (PR 8) has its own routes and calls the same placeOrder.
import {
  createOrderRequestSchema,
  orderTransitionRequestSchema,
  ordersQuerySchema,
  type Order,
  type OrdersResponse,
} from '@stockroom/shared';
import type { Request, Router } from 'express';
import { requireOrgAccess } from '../orgs/org-access.ts';
import type { PaymentProvider } from '../payments/provider.ts';
import { getOrder, listOrders, placeOrder, transitionOrder } from './orders.service.ts';

export function ordersRoutes(org: Router, paymentProvider: PaymentProvider | null): void {
  org.get('/orders', async (req, res) => {
    const { orgId } = requireOrgAccess(req);
    const query = ordersQuerySchema.parse(req.query);
    res.json((await listOrders(orgId, query)) satisfies OrdersResponse);
  });

  // Phone and email orders: daily work, so every member may enter one.
  org.post('/orders', async (req, res) => {
    const { orgId, userId } = requireOrgAccess(req);
    const input = createOrderRequestSchema.parse(req.body);
    const order = await placeOrder(orgId, { ...input, source: 'staff' }, { userId });
    res.status(201).json(order satisfies Order);
  });

  org.get('/orders/:orderId', async (req, res) => {
    const { orgId } = requireOrgAccess(req);
    res.json((await getOrder(orgId, param(req, 'orderId'))) satisfies Order);
  });

  // Who may make which change is the shared transition table (ADR 0017), checked by the
  // service with the caller's role.
  org.post('/orders/:orderId/transitions', async (req, res) => {
    const actor = requireOrgAccess(req);
    const input = orderTransitionRequestSchema.parse(req.body);
    const order = await transitionOrder(
      actor,
      param(req, 'orderId'),
      input,
      new Date(),
      paymentProvider,
    );
    res.json(order satisfies Order);
  });
}

/** Express 5 types params as string | string[]; named params are always one string. */
function param(req: Request, name: string): string {
  const value = req.params[name];
  return typeof value === 'string' ? value : '';
}

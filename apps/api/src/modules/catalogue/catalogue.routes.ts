// HTTP layer for products, variants and stock, under /orgs/:orgId (M2 design note, "API").
// Mounted on the org router, so membership, the tenant context (ADR 0012) and the session
// checks for reads and writes are already done when these handlers run.
import {
  createProductRequestSchema,
  createVariantRequestSchema,
  productsQuerySchema,
  stockAdjustmentRequestSchema,
  stockMovementsQuerySchema,
  updateProductRequestSchema,
  updateVariantRequestSchema,
  type Product,
  type ProductsResponse,
  type StockMovementsResponse,
  type Variant,
} from '@stockroom/shared';
import type { Request, Router } from 'express';
import { requireOrgAccess, requireRole } from '../orgs/org-access.ts';
import {
  addVariant,
  adjustStock,
  archiveVariant,
  createProduct,
  getProduct,
  listProducts,
  listStockMovements,
  updateProduct,
  updateVariant,
  type Actor,
} from './catalogue.service.ts';

/** The catalogue (what is sold, and at what price) is for owners and admins. */
function catalogueEditor(req: Request): Actor {
  const { orgId, userId } = requireRole(req, 'owner', 'admin');
  return { orgId, userId };
}

export function catalogueRoutes(org: Router): void {
  org.get('/products', async (req, res) => {
    const { orgId } = requireOrgAccess(req);
    const query = productsQuerySchema.parse(req.query);
    res.json((await listProducts(orgId, query)) satisfies ProductsResponse);
  });

  org.post('/products', async (req, res) => {
    const actor = catalogueEditor(req);
    const input = createProductRequestSchema.parse(req.body);
    res.status(201).json((await createProduct(actor, input)) satisfies Product);
  });

  org.get('/products/:productId', async (req, res) => {
    const { orgId } = requireOrgAccess(req);
    res.json((await getProduct(orgId, param(req, 'productId'))) satisfies Product);
  });

  org.patch('/products/:productId', async (req, res) => {
    const actor = catalogueEditor(req);
    const changes = updateProductRequestSchema.parse(req.body);
    const product = await updateProduct(actor, param(req, 'productId'), changes);
    res.json(product satisfies Product);
  });

  org.post('/products/:productId/variants', async (req, res) => {
    const actor = catalogueEditor(req);
    const input = createVariantRequestSchema.parse(req.body);
    const variant = await addVariant(actor, param(req, 'productId'), input);
    res.status(201).json(variant satisfies Variant);
  });

  org.patch('/products/:productId/variants/:variantId', async (req, res) => {
    const actor = catalogueEditor(req);
    const changes = updateVariantRequestSchema.parse(req.body);
    const variant = await updateVariant(
      actor,
      param(req, 'productId'),
      param(req, 'variantId'),
      changes,
    );
    res.json(variant satisfies Variant);
  });

  // Archives rather than deletes: old orders and the ledger still point at the variant.
  org.delete('/products/:productId/variants/:variantId', async (req, res) => {
    const actor = catalogueEditor(req);
    const variant = await archiveVariant(actor, param(req, 'productId'), param(req, 'variantId'));
    res.json(variant satisfies Variant);
  });

  // Counting and receiving stock is daily work: every member may adjust.
  org.post('/variants/:variantId/stock-adjustments', async (req, res) => {
    const { orgId, userId } = requireOrgAccess(req);
    const input = stockAdjustmentRequestSchema.parse(req.body);
    const variant = await adjustStock({ orgId, userId }, param(req, 'variantId'), input);
    res.json(variant satisfies Variant);
  });

  org.get('/stock-movements', async (req, res) => {
    const { orgId } = requireOrgAccess(req);
    const query = stockMovementsQuerySchema.parse(req.query);
    res.json((await listStockMovements(orgId, query)) satisfies StockMovementsResponse);
  });
}

/** Express 5 types params as string | string[]; named params are always one string. */
function param(req: Request, name: string): string {
  const value = req.params[name];
  return typeof value === 'string' ? value : '';
}

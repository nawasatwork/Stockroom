// HTTP layer for products, variants and stock, under /orgs/:orgId (M2 design note, "API").
// Mounted on the org router, so membership, the tenant context (ADR 0012) and the session
// checks for reads and writes are already done when these handlers run.
import {
  addImageRequestSchema,
  createProductRequestSchema,
  imageUploadRequestSchema,
  reorderImagesRequestSchema,
  createVariantRequestSchema,
  productsQuerySchema,
  stockAdjustmentRequestSchema,
  stockMovementsQuerySchema,
  updateProductRequestSchema,
  updateVariantRequestSchema,
  type ImageUploadResponse,
  type Product,
  type ProductsResponse,
  type StockMovementsResponse,
  type Variant,
} from '@stockroom/shared';
import type { Request, Router } from 'express';
import type { ObjectStorage } from '../../lib/storage.ts';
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
import { addImage, removeImage, reorderImages, requestImageUpload } from './images.service.ts';

/** The catalogue (what is sold, and at what price) is for owners and admins. */
function catalogueEditor(req: Request): Actor {
  const { orgId, userId } = requireRole(req, 'owner', 'admin');
  return { orgId, userId };
}

/** `storage` is null when image storage isn't configured (uploads then answer 503). */
export function catalogueRoutes(org: Router, storage: ObjectStorage | null): void {
  org.get('/products', async (req, res) => {
    const { orgId } = requireOrgAccess(req);
    const query = productsQuerySchema.parse(req.query);
    res.json((await listProducts(orgId, query, storage)) satisfies ProductsResponse);
  });

  org.post('/products', async (req, res) => {
    const actor = catalogueEditor(req);
    const input = createProductRequestSchema.parse(req.body);
    res.status(201).json((await createProduct(actor, input)) satisfies Product);
  });

  org.get('/products/:productId', async (req, res) => {
    const { orgId } = requireOrgAccess(req);
    res.json((await getProduct(orgId, param(req, 'productId'), storage)) satisfies Product);
  });

  org.patch('/products/:productId', async (req, res) => {
    const actor = catalogueEditor(req);
    const changes = updateProductRequestSchema.parse(req.body);
    const product = await updateProduct(actor, param(req, 'productId'), changes, storage);
    res.json(product satisfies Product);
  });

  // Images (ADR 0018): ask for an upload URL, PUT the file to storage, then add it.
  org.post('/products/:productId/image-uploads', async (req, res) => {
    const actor = catalogueEditor(req);
    const input = imageUploadRequestSchema.parse(req.body);
    const upload = await requestImageUpload(actor, storage, param(req, 'productId'), input);
    res.status(201).json(upload satisfies ImageUploadResponse);
  });

  org.post('/products/:productId/images', async (req, res) => {
    const actor = catalogueEditor(req);
    const { uploadId } = addImageRequestSchema.parse(req.body);
    const product = await addImage(actor, storage, param(req, 'productId'), uploadId);
    res.status(201).json(product satisfies Product);
  });

  org.put('/products/:productId/images/order', async (req, res) => {
    const actor = catalogueEditor(req);
    const { imageIds } = reorderImagesRequestSchema.parse(req.body);
    const product = await reorderImages(actor, storage, param(req, 'productId'), imageIds);
    res.json(product satisfies Product);
  });

  org.delete('/products/:productId/images/:imageId', async (req, res) => {
    const actor = catalogueEditor(req);
    const product = await removeImage(
      actor,
      storage,
      param(req, 'productId'),
      param(req, 'imageId'),
    );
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

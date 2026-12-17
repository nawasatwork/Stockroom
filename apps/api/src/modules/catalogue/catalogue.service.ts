// Products, variants and stock adjustments (M2 design note; ADR 0015 money, ADR 0016 stock).
// Callers run inside the tenant context of the org in the URL (ADR 0012), so every query
// here names that org and the tenantScoped plugin checks it.
import {
  ErrorCode,
  LOW_STOCK,
  type CreateProductRequest,
  type CreateVariantRequest,
  type ImageContentType,
  type Product,
  type ProductsQuery,
  type ProductsResponse,
  type StockAdjustmentRequest,
  type StockMovementReason,
  type StockMovementsQuery,
  type StockMovementsResponse,
  type UpdateProductRequest,
  type UpdateVariantRequest,
  type Variant,
  createProductRequestSchema,
  createVariantRequestSchema,
} from '@stockroom/shared';
import { mongo, Types, type ClientSession, type QueryFilter } from 'mongoose';
import { decodeCursor, encodeCursor } from '../../lib/cursor.ts';
import type { ObjectStorage } from '../../lib/storage.ts';
import { AppError, notFoundError } from '../../lib/errors.ts';
import { AuditAction } from '../audit/audit.model.ts';
import { actorIds, actorNames, type Who } from '../audit/actor.ts';
import { audit } from '../audit/audit.service.ts';
import { inTransaction, type OwnWrites } from '../orgs/orgs.service.ts';
import { ProductModel, searchTokensOf, type ProductDocument } from './product.model.ts';
import { StockMovementModel, type StockMovementDocument } from './stock-movement.model.ts';
import {
  toVariantDto,
  VariantModel,
  type VariantData,
  type VariantDocument,
} from './variant.model.ts';

/** Who is acting, in which shop: from the org access middleware, or an API key. */
export type Actor = { orgId: Types.ObjectId } & Who;

// ---------------------------------------------------------------------------------------
// Reading

/**
 * `storage` signs the image URLs (ADR 0018); null when storage isn't configured, and the
 * images then have no URL.
 */
export async function getProduct(
  orgId: Types.ObjectId,
  productId: string,
  storage: ObjectStorage | null,
): Promise<Product> {
  const product = await findProduct(orgId, productId);
  const variants = await VariantModel.find({ orgId, productId: product._id });
  return toProductDto(product, variants, storage);
}

/**
 * One page of products, newest first or by name, with search and filters. Each page is a
 * range scan on an index that starts with orgId; the variants of the page come in one more
 * query.
 */
export async function listProducts(
  orgId: Types.ObjectId,
  query: ProductsQuery,
  storage: ObjectStorage | null,
): Promise<ProductsResponse> {
  const conditions: QueryFilter<ProductDocument>[] = [];
  if (query.status !== undefined) conditions.push({ status: query.status });

  if (query.q !== undefined && query.q !== '') {
    conditions.push({ $or: await searchConditions(orgId, query.q) });
  }
  if (query.stock !== undefined) conditions.push(await stockCondition(orgId, query.stock));

  const newest = query.sort === 'newest';
  if (query.cursor !== undefined) {
    const { value, id } = decodeCursor(query.sort, query.cursor);
    conditions.push(
      newest
        ? {
            $or: [
              { createdAt: { $lt: new Date(value) } },
              { createdAt: new Date(value), _id: { $lt: id } },
            ],
          }
        : { $or: [{ nameLower: { $gt: value } }, { nameLower: value, _id: { $gt: id } }] },
    );
  }

  const filter: QueryFilter<ProductDocument> =
    conditions.length === 0 ? { orgId } : { orgId, $and: conditions };
  // One extra row tells us whether there is a next page. Plain data (`lean`), not Mongoose
  // documents: a list only reads them, and building documents was the largest cost of the
  // shop's busiest page under load (load/README.md). The tenant guard still applies: it
  // runs before the query.
  const rows = await ProductModel.find(filter)
    .sort(newest ? { createdAt: -1, _id: -1 } : { nameLower: 1, _id: 1 })
    .limit(query.limit + 1)
    .lean();
  const page = rows.slice(0, query.limit);

  const variants = await VariantModel.find({
    orgId,
    productId: { $in: page.map((p) => p._id) },
  }).lean();
  const byProduct = Map.groupBy(variants, (v) => v.productId.toString());
  const last = page.at(-1);
  return {
    products: await Promise.all(
      page.map((p) => toProductDto(p, byProduct.get(p._id.toString()) ?? [], storage)),
    ),
    nextCursor:
      rows.length > query.limit && last !== undefined
        ? encodeCursor(query.sort, newest ? last.createdAt.toISOString() : last.nameLower, last._id)
        : null,
  };
}

/**
 * Each typed word must be the start of some word in the name ("blu shi" finds "Blue
 * T-shirt"); or the whole query is the start of a SKU. Prefix regexes on an indexed field
 * use the index; the text is escaped so it is never a pattern.
 */
async function searchConditions(
  orgId: Types.ObjectId,
  q: string,
): Promise<QueryFilter<ProductDocument>[]> {
  const terms = searchTokensOf(q);
  const options: QueryFilter<ProductDocument>[] = [];
  if (terms.length > 0) {
    options.push({
      $and: terms.map((term) => ({ searchTokens: { $regex: `^${escapeRegex(term)}` } })),
    });
  }
  const skuMatches = await VariantModel.distinct('productId', {
    orgId,
    skuKey: { $regex: `^${escapeRegex(q.toLowerCase())}` },
  });
  options.push({ _id: { $in: skuMatches } });
  return options;
}

/**
 * Stock lives on variants, so the filter first finds the products with a matching
 * variant. Fine for a small shop's catalogue; a stored per-product total would be the next
 * step if catalogues grow large (design note).
 */
async function stockCondition(
  orgId: Types.ObjectId,
  stock: 'in' | 'low' | 'out',
): Promise<QueryFilter<ProductDocument>> {
  const available = { $subtract: ['$onHand', '$reserved'] };
  const inStock = await VariantModel.distinct('productId', {
    orgId,
    archivedAt: null,
    $expr: { $gt: [available, 0] },
  });
  if (stock === 'in') return { _id: { $in: inStock } };
  if (stock === 'out') return { _id: { $nin: inStock } };
  const low = await VariantModel.distinct('productId', {
    orgId,
    archivedAt: null,
    $expr: { $and: [{ $gt: [available, 0] }, { $lte: [available, LOW_STOCK] }] },
  });
  return { _id: { $in: low } };
}

// ---------------------------------------------------------------------------------------
// Writing the catalogue (owner and admin; checked by the routes)

/** Creates the product with its first variant and opening stock, all or nothing. */
export async function createProduct(actor: Actor, input: CreateProductRequest): Promise<Product> {
  const { name, description, status, variant } = createProductRequestSchema.parse(input);
  const { product, created } = await inTransaction(async (session) => {
    const [product] = await ProductModel.create(
      [{ ...productNameFields(name), description, status }],
      { session },
    );
    if (product === undefined) throw new Error('Product was not created');
    const created = await insertVariant(actor, product, variant, 0, session);
    return { product, created };
  });

  await audit({
    action: AuditAction.PRODUCT_CREATED,
    orgId: actor.orgId,
    ...actorIds(actor),
    targetType: 'product',
    targetId: product._id.toString(),
    meta: { name, sku: created.sku, priceMinor: created.priceMinor },
  });
  // A new product has no images yet: nothing to sign.
  return toProductDto(product, [created], null);
}

export async function updateProduct(
  actor: Actor,
  productId: string,
  changes: UpdateProductRequest,
  storage: ObjectStorage | null,
): Promise<Product> {
  const product = await findProduct(actor.orgId, productId);
  const changed = applyChanges(product, changes, ['name', 'description', 'status']);
  if (changes.name !== undefined) product.set(productNameFields(changes.name));
  if (Object.keys(changed).length > 0) {
    await product.save();
    await audit({
      action: AuditAction.PRODUCT_UPDATED,
      orgId: actor.orgId,
      ...actorIds(actor),
      targetType: 'product',
      targetId: product._id.toString(),
      // A description can be long; the log notes that it changed, not the text.
      meta: { changes: redactDescription(changed) },
    });
  }
  return getProduct(actor.orgId, productId, storage);
}

export async function addVariant(
  actor: Actor,
  productId: string,
  input: CreateVariantRequest,
): Promise<Variant> {
  const parsed = createVariantRequestSchema.parse(input);
  const product = await findProduct(actor.orgId, productId);
  const variant = await inTransaction(async (session) => {
    const last = await VariantModel.findOne({ orgId: actor.orgId, productId: product._id })
      .sort({ position: -1 })
      .session(session);
    return insertVariant(actor, product, parsed, (last?.position ?? -1) + 1, session);
  });
  await audit({
    action: AuditAction.VARIANT_CREATED,
    orgId: actor.orgId,
    ...actorIds(actor),
    targetType: 'variant',
    targetId: variant._id.toString(),
    meta: { productId, sku: variant.sku, priceMinor: variant.priceMinor },
  });
  return toVariantDto(variant);
}

export async function updateVariant(
  actor: Actor,
  productId: string,
  variantId: string,
  changes: UpdateVariantRequest,
): Promise<Variant> {
  const variant = await findVariant(actor.orgId, productId, variantId);
  const changed = applyChanges(variant, changes, ['sku', 'title', 'priceMinor']);
  if (changes.sku !== undefined) variant.skuKey = changes.sku.toLowerCase();
  if (Object.keys(changed).length > 0) {
    try {
      await variant.save();
    } catch (error) {
      throw isDuplicateSku(error) ? skuTaken(changes.sku ?? variant.sku) : error;
    }
    await audit({
      action: AuditAction.VARIANT_UPDATED,
      orgId: actor.orgId,
      ...actorIds(actor),
      targetType: 'variant',
      targetId: variant._id.toString(),
      meta: { productId, sku: variant.sku, changes: changed },
    });
  }
  return toVariantDto(variant);
}

/**
 * Retires a variant: it stays for old orders and the ledger, keeps its SKU, but is no
 * longer sold. Refused for a product's last active variant, and while stock is reserved
 * for pending orders.
 */
export async function archiveVariant(
  actor: Actor,
  productId: string,
  variantId: string,
): Promise<Variant> {
  const variant = await findVariant(actor.orgId, productId, variantId);
  if (variant.archivedAt !== null) return toVariantDto(variant);
  if (variant.reserved > 0) {
    throw new AppError(409, ErrorCode.INSUFFICIENT_STOCK, 'Stock is reserved', {
      detail: `${String(variant.reserved)} units are reserved for pending orders. Finish or cancel them first.`,
    });
  }
  const archived = await inTransaction(async (session) => {
    const others = await VariantModel.countDocuments({
      orgId: actor.orgId,
      productId: variant.productId,
      archivedAt: null,
      _id: { $ne: variant._id },
    }).session(session);
    if (others === 0) {
      throw new AppError(409, ErrorCode.LAST_VARIANT, 'Last variant', {
        detail: 'A product needs at least one active variant. Archive the product instead.',
      });
    }
    // Conditional, so a reservation that slipped in since the read above wins.
    const updated = await VariantModel.findOneAndUpdate(
      { orgId: actor.orgId, _id: variant._id, archivedAt: null, reserved: 0 },
      { $set: { archivedAt: new Date() } },
      { returnDocument: 'after', session },
    );
    if (updated === null) throw notFoundError('No such variant.');
    return updated;
  });
  await audit({
    action: AuditAction.VARIANT_ARCHIVED,
    orgId: actor.orgId,
    ...actorIds(actor),
    targetType: 'variant',
    targetId: variantId,
    meta: { productId, sku: archived.sku },
  });
  return toVariantDto(archived);
}

// ---------------------------------------------------------------------------------------
// Stock (every member)

/**
 * Adds or removes units on hand. One conditional update: it only applies if the result
 * stays at or above zero and at or above what is reserved, so two adjustments at once
 * can't take stock below either (ADR 0016). The ledger entry is in the same transaction.
 */
export async function adjustStock(
  actor: Actor,
  variantId: string,
  { delta, note }: StockAdjustmentRequest,
  own?: OwnWrites<Variant>,
): Promise<Variant> {
  const id = objectId(variantId, 'No such variant.');
  return inTransaction(async (session) => {
    await own?.before(session);
    const after = { $add: ['$onHand', delta] };
    const updated = await VariantModel.findOneAndUpdate(
      {
        orgId: actor.orgId,
        _id: id,
        archivedAt: null,
        $expr: { $and: [{ $gte: [after, 0] }, { $gte: [after, '$reserved'] }] },
      },
      { $inc: { onHand: delta } },
      { returnDocument: 'after', session },
    );
    if (updated === null) {
      const current = await VariantModel.findOne({
        orgId: actor.orgId,
        _id: id,
        archivedAt: null,
      }).session(session);
      if (current === null) throw notFoundError('No such variant.');
      throw new AppError(409, ErrorCode.INSUFFICIENT_STOCK, 'Not enough stock', {
        detail: `${String(current.onHand)} on hand, ${String(current.reserved)} reserved: can't remove ${String(-delta)}.`,
      });
    }
    await StockMovementModel.create(
      [
        {
          variantId: updated._id,
          productId: updated.productId,
          onHandDelta: delta,
          reason: 'adjustment',
          ...actorIds(actor),
          note,
        },
      ],
      { session },
    );
    const variant = toVariantDto(updated);
    await own?.after(session, variant);
    return variant;
  });
}

export async function listStockMovements(
  orgId: Types.ObjectId,
  { variantId, before, limit }: StockMovementsQuery,
): Promise<StockMovementsResponse> {
  const filter: QueryFilter<StockMovementDocument> = { orgId };
  if (variantId !== undefined) filter.variantId = new Types.ObjectId(variantId);
  if (before !== undefined) filter._id = { $lt: new Types.ObjectId(before) };
  const rows = await StockMovementModel.find(filter)
    .sort({ _id: -1 })
    .limit(limit + 1);
  const page = rows.slice(0, limit);

  const nameOf = await actorNames(orgId, page);
  return {
    movements: page.map((m) => {
      const actor = nameOf(m);
      return {
        id: m._id.toString(),
        variantId: m.variantId.toString(),
        productId: m.productId.toString(),
        onHandDelta: m.onHandDelta,
        reservedDelta: m.reservedDelta,
        reason: m.reason,
        orderId: m.orderId?.toString() ?? null,
        actor: actor === null ? null : { id: actor.id, name: actor.name },
        note: m.note,
        at: m.at.toISOString(),
      };
    }),
    nextCursor: rows.length > limit ? (page.at(-1)?._id.toString() ?? null) : null,
  };
}

// ---------------------------------------------------------------------------------------
// Helpers

/** A product's name and everything derived from it: always written together. */
export function productNameFields(name: string) {
  return { name, nameLower: name.toLowerCase(), searchTokens: searchTokensOf(name) };
}

export async function insertVariant(
  actor: Actor,
  product: ProductDocument,
  input: { sku: string; title: string; priceMinor: number; onHand: number },
  position: number,
  session: ClientSession,
  ledger: { reason: StockMovementReason; note: string } = {
    reason: 'adjustment',
    note: 'Opening stock',
  },
): Promise<VariantDocument> {
  let variant: VariantDocument | undefined;
  try {
    [variant] = await VariantModel.create(
      [
        {
          productId: product._id,
          sku: input.sku,
          skuKey: input.sku.toLowerCase(),
          title: input.title,
          priceMinor: input.priceMinor,
          onHand: input.onHand,
          position,
        },
      ],
      { session },
    );
  } catch (error) {
    throw isDuplicateSku(error) ? skuTaken(input.sku) : error;
  }
  if (variant === undefined) throw new Error('Variant was not created');
  if (input.onHand > 0) {
    await StockMovementModel.create(
      [
        {
          variantId: variant._id,
          productId: product._id,
          onHandDelta: input.onHand,
          ...ledger,
          ...actorIds(actor),
        },
      ],
      { session },
    );
  }
  return variant;
}

/** The same by id, for a caller that doesn't know its product (the public API). */
export async function findVariantById(
  orgId: Types.ObjectId,
  variantId: string,
): Promise<VariantDocument> {
  const id = objectId(variantId, 'No such variant.');
  const variant = await VariantModel.findOne({ orgId, _id: id });
  if (variant === null) throw notFoundError('No such variant.');
  return variant;
}

/** The variant with exactly this SKU, ignoring case; a shop has at most one. */
export async function findVariantBySku(
  orgId: Types.ObjectId,
  sku: string,
): Promise<Variant | null> {
  const variant = await VariantModel.findOne({ orgId, skuKey: sku.toLowerCase() });
  return variant === null ? null : toVariantDto(variant);
}

export async function findProduct(
  orgId: Types.ObjectId,
  productId: string,
): Promise<ProductDocument> {
  const product = await ProductModel.findOne({
    orgId,
    _id: objectId(productId, 'No such product.'),
  });
  if (product === null) throw notFoundError('No such product.');
  return product;
}

async function findVariant(
  orgId: Types.ObjectId,
  productId: string,
  variantId: string,
): Promise<VariantDocument> {
  const variant = await VariantModel.findOne({
    orgId,
    _id: objectId(variantId, 'No such variant.'),
    productId: objectId(productId, 'No such variant.'),
  });
  if (variant === null) throw notFoundError('No such variant.');
  return variant;
}

/**
 * What toProductDto reads: a full document, or a `.lean()` one. As with VariantData, fields
 * the schema got later (images, in M3) can be missing from older products read lean.
 */
type ProductData = Pick<ProductDocument, '_id' | 'name' | 'status' | 'createdAt' | 'updatedAt'> & {
  description?: string | null;
  images?:
    | readonly { _id: Types.ObjectId; key: string; contentType: ImageContentType; size: number }[]
    | null;
};

async function toProductDto(
  product: ProductData,
  variants: VariantData[],
  storage: ObjectStorage | null,
): Promise<Product> {
  const archived = (v: VariantData) => Number((v.archivedAt ?? null) !== null);
  const ordered = [...variants].sort(
    (a, b) => archived(a) - archived(b) || (a.position ?? 0) - (b.position ?? 0),
  );
  // Signed locally, no network call: cheap even for a full page of products.
  const images = await Promise.all(
    (product.images ?? []).map(async (image) => ({
      id: image._id.toString(),
      url: storage === null ? null : await storage.signedReadUrl(image.key),
      contentType: image.contentType,
      size: image.size,
    })),
  );
  return {
    id: product._id.toString(),
    name: product.name,
    description: product.description ?? '',
    status: product.status,
    variants: ordered.map(toVariantDto),
    images,
    createdAt: product.createdAt.toISOString(),
    updatedAt: product.updatedAt.toISOString(),
  };
}

/** Sets the fields that really change; returns them as `{ field: { from, to } }`. */
function applyChanges(
  doc: { get(path: string): unknown; set(path: string, value: unknown): unknown },
  changes: Record<string, unknown>,
  fields: readonly string[],
): Record<string, { from: unknown; to: unknown }> {
  const changed: Record<string, { from: unknown; to: unknown }> = {};
  for (const field of fields) {
    const to = changes[field];
    const from = doc.get(field);
    if (to !== undefined && to !== from) {
      changed[field] = { from, to };
      doc.set(field, to);
    }
  }
  return changed;
}

function redactDescription(changed: Record<string, { from: unknown; to: unknown }>) {
  const { description, ...rest } = changed;
  return description === undefined ? rest : { ...rest, description: 'changed' };
}

export function objectId(id: string, notFound: string): Types.ObjectId {
  if (!Types.ObjectId.isValid(id)) throw notFoundError(notFound);
  return new Types.ObjectId(id);
}

/** Text to match literally inside a regex: a search for ".*" finds ".*", not everything. */
export function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isDuplicateSku(error: unknown): boolean {
  return (
    error instanceof mongo.MongoServerError &&
    error.code === 11000 &&
    JSON.stringify(error.keyPattern ?? {}).includes('skuKey')
  );
}

function skuTaken(sku: string): AppError {
  return new AppError(409, ErrorCode.SKU_TAKEN, 'SKU already used', {
    detail: `Another variant in this shop already has the SKU "${sku}".`,
    errors: [{ path: 'sku', message: 'Already used in this shop' }],
  });
}

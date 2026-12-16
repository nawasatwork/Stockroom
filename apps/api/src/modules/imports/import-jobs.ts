// The two background jobs of an import (ADR 0026). `import.check` reads the file and writes
// down what each row would do. `import.apply` does it, row by row, and can stop and go on
// anywhere: a row's result is written in the same transaction as its change.
import { MAX_IMPORT_BYTES, type ImportCounts } from '@stockroom/shared';
import { Types, type ClientSession } from 'mongoose';
import { z } from 'zod';
import { AppError } from '../../lib/errors.ts';
import { getRequestContext } from '../../lib/request-context.ts';
import type { ObjectStorage } from '../../lib/storage.ts';
import { actorIds } from '../audit/actor.ts';
import { insertVariant, productNameFields, type Actor } from '../catalogue/catalogue.service.ts';
import { ProductModel } from '../catalogue/product.model.ts';
import { StockMovementModel } from '../catalogue/stock-movement.model.ts';
import { VariantModel } from '../catalogue/variant.model.ts';
import type { Jobs } from '../jobs/jobs.service.ts';
import { PermanentJobError, type JobHandler } from '../jobs/runner.ts';
import { inTransaction } from '../orgs/orgs.service.ts';
import { ImportFileError, readImportFile, type FileRow } from './import-file.ts';
import {
  belowReserved,
  planImport,
  type ImportData,
  type KnownCatalogue,
  type PlannedRow,
} from './import-plan.ts';
import {
  CHANGING_ACTIONS,
  ImportModel,
  ImportRowModel,
  type ImportDocument,
  type ImportRowDocument,
} from './import.model.ts';
import { applyJob, deleteRows } from './imports.service.ts';

const checkJobSchema = z.object({ orgId: z.string(), importId: z.string() });
export type ImportCheckJob = z.infer<typeof checkJobSchema>;

const applyJobSchema = checkJobSchema.extend({ run: z.number(), part: z.number() });
export type ImportApplyJob = z.infer<typeof applyJobSchema>;

const SECOND = 1000;
const MINUTE = 60 * SECOND;

// ---------------------------------------------------------------------------------------
// Checking

export function createImportCheckHandler({
  storage,
}: {
  storage: ObjectStorage | null;
}): JobHandler {
  return {
    retryDelaysMs: [5 * SECOND, MINUTE],

    async run(payload) {
      const ids = idsOf(checkJobSchema, payload);
      const doc = await ImportModel.findOne({ ...ids, status: 'checking' });
      // Cancelled meanwhile, or checked by a worker that died before saying so.
      if (doc === null) return;
      if (storage === null) throw new PermanentJobError('File storage is off');

      let rows: FileRow[];
      let ignoredColumns: string[];
      try {
        // One byte more than allowed, to notice a file that is too large.
        const bytes = await storage.readStart(doc.fileKey, MAX_IMPORT_BYTES + 1);
        if (bytes?.length !== doc.size) {
          throw new ImportFileError('The file is not there any more. Upload it again.');
        }
        ({ rows, ignoredColumns } = readImportFile(bytes));
      } catch (error) {
        if (!(error instanceof ImportFileError)) throw error;
        await settle(ids, 'checking', { status: 'failed', problem: error.message });
        return;
      }

      const catalogue = await loadCatalogue(ids.orgId, rows);
      const newId = () => new Types.ObjectId().toString();
      const planned = planImport(rows, doc.currency, catalogue, newId);

      // Whatever an earlier attempt wrote.
      await deleteRows(ids.orgId, [doc._id]);
      const createdAt = new Date();
      await ImportRowModel.insertMany(
        planned.map((row) => ({ ...row, importId: doc._id, createdAt })),
      );
      const ready = await ImportModel.updateOne(
        { ...ids, status: 'checking' },
        {
          $set: {
            status: 'ready',
            counts: countActions(planned),
            ignoredColumns,
            checkedAt: createdAt,
          },
        },
      );
      // Cancelled while we were writing.
      if (ready.matchedCount === 0) await deleteRows(ids.orgId, [doc._id]);
    },

    async onDead(payload) {
      const problem = 'The file could not be read because of a problem on our side. Try again.';
      await settle(idsOf(checkJobSchema, payload), 'checking', { status: 'failed', problem });
    },
  };
}

/** Everything the plan needs to know about the shop, in a few queries. */
async function loadCatalogue(orgId: Types.ObjectId, rows: FileRow[]): Promise<KnownCatalogue> {
  const skuKeys = rows.flatMap(({ cells }) => cells.sku?.toLowerCase() ?? []);
  const variants = await VariantModel.find({ orgId, skuKey: { $in: skuKeys } }).lean();
  const bySku = new Map(
    variants.map((v) => [
      v.skuKey,
      {
        productId: v.productId.toString(),
        title: v.title,
        priceMinor: v.priceMinor,
        onHand: v.onHand,
        reserved: v.reserved,
        archived: v.archivedAt != null,
      },
    ]),
  );
  // A new SKU may belong to a product that is already there, under this name.
  const newNames = rows.flatMap(({ cells: { sku, name } }) =>
    sku === undefined || name === undefined || bySku.has(sku.toLowerCase())
      ? []
      : name.toLowerCase(),
  );
  const products = await ProductModel.find(
    {
      orgId,
      $or: [
        { _id: { $in: variants.map((v) => v.productId) } },
        { nameLower: { $in: newNames }, status: { $ne: 'archived' } },
      ],
    },
    { name: 1, description: 1, status: 1 },
  ).lean();
  return {
    variants: bySku,
    products: new Map(
      products.map(({ _id, name, description, status }) => {
        const id = _id.toString();
        return [id, { id, name, description, status }];
      }),
    ),
  };
}

function countActions(rows: readonly PlannedRow[]): ImportCounts {
  const counts = { new_product: 0, new_variant: 0, update: 0, unchanged: 0, error: 0 };
  for (const { action } of rows) counts[action] += 1;
  return counts;
}

// ---------------------------------------------------------------------------------------
// Applying

/** Short, so that other jobs get their turn, and far below a function's time limit. */
const BUDGET_MS = 20 * SECOND;
const BATCH = 100;

export function createImportApplyHandler({
  jobs,
  budgetMs = BUDGET_MS,
}: {
  jobs: Jobs;
  /** For tests: how long one job works before it hands on to the next. */
  budgetMs?: number;
}): JobHandler {
  return {
    retryDelaysMs: [5 * SECOND, 30 * SECOND, 2 * MINUTE, 5 * MINUTE],

    async run(payload) {
      const { run, part } = parse(applyJobSchema, payload);
      const ids = idsOf(applyJobSchema, payload);
      const doc = await ImportModel.findOne({ ...ids, status: 'applying', run });
      if (doc === null) return;
      const { orgId } = ids;
      const until = Date.now() + budgetMs;

      for (;;) {
        const rows = await ImportRowModel.find({
          ...{ orgId, importId: doc._id, result: null },
          action: { $in: [...CHANGING_ACTIONS] },
        })
          .sort({ row: 1 })
          .limit(BATCH);
        if (rows.length === 0) break;
        for (const row of rows) await applyRow(doc, row);
        await ImportModel.updateOne(ids, { $set: await countResults(orgId, doc._id) });
        if (Date.now() >= until) {
          await jobs.add(applyJob(doc, part + 1));
          return;
        }
      }
      const results = await countResults(orgId, doc._id);
      await settle(ids, 'applying', { status: 'done', ...results });
    },

    async onDead(payload) {
      const { run } = parse(applyJobSchema, payload);
      const ids = idsOf(applyJobSchema, payload);
      await ImportModel.updateOne(
        { ...ids, status: 'applying', run },
        {
          $set: {
            status: 'stopped',
            problem: 'The import stopped because of a problem on our side.',
            ...(await countResults(ids.orgId, ids._id)),
          },
        },
      );
    },
  };
}

/** The row can't be applied any more: the shop has changed since the check. */
class RowProblem extends Error {}

async function applyRow(doc: ImportDocument, row: ImportRowDocument): Promise<void> {
  const mine = { orgId: doc.orgId, _id: row._id, result: null };
  try {
    await inTransaction(async (session) => {
      // Claimed and done in one step. A second worker finds nothing to claim.
      const claimed = await ImportRowModel.updateOne(
        mine,
        { $set: { result: 'applied' }, $unset: { data: 1 } },
        { session },
      );
      if (claimed.matchedCount === 1) await writeRow(doc, row, session);
    });
  } catch (error) {
    if (!(error instanceof RowProblem || error instanceof AppError)) throw error;
    const message = error instanceof AppError ? (error.detail ?? error.message) : error.message;
    getRequestContext()?.log.info({ import: { row: row.row } }, 'Import row not applied');
    await ImportRowModel.updateOne(mine, {
      $set: { result: 'failed', problems: [{ column: null, message }] },
      $unset: { data: 1 },
    });
  }
}

async function writeRow(
  doc: ImportDocument,
  row: ImportRowDocument,
  session: ClientSession,
): Promise<void> {
  const { orgId } = doc;
  const { productId: _id } = row;
  if (_id === null || _id === undefined) throw new RowProblem('This row has no product.');
  const data = (row.data ?? {}) as ImportData;
  const { title, priceMinor, stock, name, ...rest } = data;
  const actor: Actor = { orgId, userId: (doc.appliedBy ?? doc.startedBy).toString() };
  const ledger = { reason: 'import' as const, note: `Import of ${doc.fileName}` };

  let product = await ProductModel.findOne({ orgId, _id }).session(session);
  if (product === null) {
    // Any of a new product's rows may be the first to get here, if another one failed.
    [product = null] = await ProductModel.create(
      [{ _id, ...productNameFields(row.name), ...rest }],
      { session },
    );
    if (product === null) throw new Error('Product was not created');
  } else if (name !== undefined || Object.keys(rest).length > 0) {
    const changes = { ...rest, ...(name === undefined ? {} : productNameFields(name)) };
    await ProductModel.updateOne({ orgId, _id }, { $set: changes }, { session });
  }

  const variant = await VariantModel.findOne({ orgId, skuKey: row.sku.toLowerCase() }).session(
    session,
  );
  if (row.action !== 'update') {
    if (variant !== null) throw new RowProblem('This SKU was added to the shop after the check.');
    if (priceMinor === undefined) throw new RowProblem('This row has no price.');
    const last = await VariantModel.findOne({ orgId, productId: _id })
      .sort({ position: -1 })
      .session(session);
    const input = { sku: row.sku, title: title ?? '', priceMinor, onHand: stock ?? 0 };
    await insertVariant(actor, product, input, (last?.position ?? -1) + 1, session, ledger);
    return;
  }

  if (variant?.productId.equals(_id) !== true) {
    throw new RowProblem('This SKU was changed after the check.');
  }
  if (variant.archivedAt != null)
    throw new RowProblem('This variant was archived after the check.');
  if (stock !== undefined && stock < variant.reserved) {
    throw new RowProblem(belowReserved(variant.reserved));
  }
  const changes = {
    ...(title === undefined ? {} : { title }),
    ...(priceMinor === undefined ? {} : { priceMinor }),
    ...(stock === undefined ? {} : { onHand: stock }),
  };
  if (Object.keys(changes).length === 0) return;
  // An order that changes this variant at the same moment makes one of the two
  // transactions start again, so `onHand` and `reserved` are still the ones read above.
  await VariantModel.updateOne({ orgId, _id: variant._id }, { $set: changes }, { session });
  const delta = (stock ?? variant.onHand) - variant.onHand;
  if (delta === 0) return;
  await StockMovementModel.create(
    [
      {
        ...{ variantId: variant._id, productId: _id, onHandDelta: delta },
        ...{ ...ledger, ...actorIds(actor) },
      },
    ],
    { session },
  );
}

async function countResults(
  orgId: Types.ObjectId,
  importId: Types.ObjectId,
): Promise<{ applied: number; failed: number }> {
  const count = (result: 'applied' | 'failed') =>
    ImportRowModel.countDocuments({ orgId, importId, result });
  return { applied: await count('applied'), failed: await count('failed') };
}

// ---------------------------------------------------------------------------------------

function parse<T>(schema: z.ZodType<T>, payload: unknown): T {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) throw new PermanentJobError('Not an import this version knows');
  return parsed.data;
}

function idsOf(schema: z.ZodType<ImportCheckJob>, payload: unknown) {
  const { orgId, importId } = parse(schema, payload);
  return { orgId: new Types.ObjectId(orgId), _id: new Types.ObjectId(importId) };
}

/** Ends this stage, unless someone else already did. */
async function settle(
  ids: { orgId: Types.ObjectId; _id: Types.ObjectId },
  from: 'checking' | 'applying',
  result: { status: 'done' | 'failed'; problem?: string; applied?: number; failed?: number },
): Promise<void> {
  await ImportModel.updateOne(
    { ...ids, status: from },
    { $set: { ...result, finishedAt: new Date() } },
  );
}

// A catalogue import and its rows (ADR 0026). Tenant-scoped (ADR 0012). The rows are kept
// apart, because each is marked as done in the same transaction as its change.
import {
  CURRENCIES,
  importActionSchema,
  importColumnSchema,
  importStatusSchema,
  type ImportCounts,
} from '@stockroom/shared';
import { model, Schema, type HydratedDocumentFromSchema } from 'mongoose';
import { tenantScoped } from '../../db/tenant-scoped.ts';

const RETENTION_SECONDS = 30 * 24 * 60 * 60;

const importSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    fileName: { type: String, required: true },
    size: { type: Number, required: true },
    /** Where the file is in the bucket. The sweep deletes it soon after the check. */
    fileKey: { type: String, required: true },
    /** The shop's when the import started: what the prices in the file are in. */
    currency: { type: String, enum: CURRENCIES, required: true },
    status: { type: String, enum: importStatusSchema.options, required: true },
    problem: { type: String, default: null },
    ignoredColumns: { type: [String], default: [] },
    /** ImportCounts; null until the check is done. */
    counts: { type: Schema.Types.Mixed, default: null },
    applied: { type: Number, default: 0 },
    failed: { type: Number, default: 0 },
    /** Raised each time it is started or continued, so an earlier run's jobs do nothing. */
    run: { type: Number, default: 0 },
    startedBy: { type: Schema.Types.ObjectId, required: true },
    /** Who confirmed it: the name in the stock ledger. */
    appliedBy: { type: Schema.Types.ObjectId, default: null },
    createdAt: { type: Date, required: true, immutable: true },
    checkedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
  },
  { versionKey: false },
);

importSchema.plugin(tenantScoped);
importSchema.index({ orgId: 1, _id: -1 });
// The exception to "orgId first": MongoDB's own clean-up, no query of ours.
importSchema.index({ createdAt: 1 }, { expireAfterSeconds: RETENTION_SECONDS });

export type ImportDocument = HydratedDocumentFromSchema<typeof importSchema>;
export const ImportModel = model('Import', importSchema, 'imports');

export function countsOf(doc: ImportDocument): ImportCounts | null {
  return doc.counts as ImportCounts | null;
}

const importRowSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    importId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    row: { type: Number, required: true, immutable: true },
    sku: { type: String, default: '' },
    name: { type: String, default: '' },
    action: { type: String, enum: importActionSchema.options, required: true },
    /** Set in the transaction that applies the row, so a row is never applied twice. */
    result: { type: String, enum: ['applied', 'failed'], default: null },
    problems: {
      type: [
        new Schema(
          {
            column: { type: String, enum: [...importColumnSchema.options, null], default: null },
            message: { type: String, required: true },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    changes: {
      type: [
        new Schema(
          {
            column: { type: String, enum: importColumnSchema.options, required: true },
            from: { type: String, default: null },
            // Not `required`: Mongoose counts an empty text as missing.
            to: { type: String, default: '' },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    productId: { type: Schema.Types.ObjectId, default: null },
    /** ImportData: what to write. Removed once the row is done, to save space. */
    data: { type: Schema.Types.Mixed, default: null },
    createdAt: { type: Date, required: true, immutable: true },
  },
  { versionKey: false },
);

importRowSchema.plugin(tenantScoped);
importRowSchema.index({ orgId: 1, importId: 1, row: 1 }, { unique: true });
importRowSchema.index({ orgId: 1, importId: 1, result: 1, row: 1 });
importRowSchema.index({ createdAt: 1 }, { expireAfterSeconds: RETENTION_SECONDS });

export type ImportRowDocument = HydratedDocumentFromSchema<typeof importRowSchema>;
export const ImportRowModel = model('ImportRow', importRowSchema, 'importRows');

/** The rows that change something. */
export const CHANGING_ACTIONS = ['new_product', 'new_variant', 'update'] as const;

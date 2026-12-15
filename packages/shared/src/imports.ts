// Importing the catalogue from a CSV file (M4, ADR 0026): check first, then apply.
import { z } from 'zod';

/** The first line of the file names its columns, in any order. Only `sku` is required. */
export const IMPORT_COLUMNS = [
  'sku',
  'name',
  'variant',
  'description',
  'price',
  'stock',
  'status',
] as const;
export const importColumnSchema = z.enum(IMPORT_COLUMNS);
export type ImportColumn = z.infer<typeof importColumnSchema>;

export const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
export const MAX_IMPORT_ROWS = 5000;
/** A check this old no longer says enough about today's stock to be applied. */
export const IMPORT_CHECK_VALID_HOURS = 24;

export const startImportRequestSchema = z.object({
  fileName: z.string().trim().min(1).max(200),
  size: z
    .int()
    .min(1, { error: 'This file is empty' })
    .max(MAX_IMPORT_BYTES, { error: 'Files can be 5 MB at most' }),
});
export type StartImportRequest = z.infer<typeof startImportRequestSchema>;

/**
 * - `uploading`: waiting for the file. `checking`: reading it; nothing changes yet.
 * - `ready`: checked, waiting for someone to confirm. `applying`: changing the catalogue.
 * - `done`. `failed`: the file can't be used (`problem` says why). `cancelled`.
 * - `stopped`: our side failed halfway; it can be continued where it stopped.
 */
export const importStatusSchema = z.enum([
  'uploading',
  'checking',
  'ready',
  'applying',
  'done',
  'failed',
  'stopped',
  'cancelled',
]);
export type ImportStatus = z.infer<typeof importStatusSchema>;

/** What a row will do, decided by the check. */
export const importActionSchema = z.enum([
  'new_product',
  'new_variant',
  'update',
  'unchanged',
  'error',
]);
export type ImportAction = z.infer<typeof importActionSchema>;

export const importCountsSchema = z.object({
  new_product: z.int(),
  new_variant: z.int(),
  update: z.int(),
  unchanged: z.int(),
  error: z.int(),
});
export type ImportCounts = z.infer<typeof importCountsSchema>;

export const importSchema = z.object({
  id: z.string(),
  fileName: z.string(),
  status: importStatusSchema,
  /** Why the file can't be used, or why the import stopped. */
  problem: z.string().nullable(),
  /** Columns of the file we don't know, and left out. */
  ignoredColumns: z.array(z.string()),
  /** Null until the check is done. */
  counts: importCountsSchema.nullable(),
  /** Rows done so far, of those that change something. */
  progress: z.object({ applied: z.int(), failed: z.int(), total: z.int() }),
  startedBy: z.string().nullable(),
  createdAt: z.iso.datetime(),
  /** While `ready` or `stopped`: the last moment it can be applied or continued. */
  applyBefore: z.iso.datetime().nullable(),
  finishedAt: z.iso.datetime().nullable(),
});
export type Import = z.infer<typeof importSchema>;

export const importsResponseSchema = z.object({
  /** False when this server has no file storage: then imports are off. */
  available: z.boolean(),
  /** The newest ten. Kept for 30 days. */
  imports: z.array(importSchema),
});
export type ImportsResponse = z.infer<typeof importsResponseSchema>;

/** PUT the file to `url` with exactly this Content-Type and size, then start the check. */
export const startImportResponseSchema = z.object({
  import: importSchema,
  upload: z.object({ url: z.url(), contentType: z.string(), expiresAt: z.iso.datetime() }),
});
export type StartImportResponse = z.infer<typeof startImportResponseSchema>;

export const importRowSchema = z.object({
  /** As a spreadsheet numbers it: the column names are row 1. */
  row: z.int(),
  sku: z.string(),
  name: z.string(),
  action: importActionSchema,
  /** Null while nothing has been done with it. */
  result: z.enum(['applied', 'failed']).nullable(),
  problems: z.array(z.object({ column: importColumnSchema.nullable(), message: z.string() })),
  /** `from` is null for something new. Long texts are cut. */
  changes: z.array(
    z.object({ column: importColumnSchema, from: z.string().nullable(), to: z.string() }),
  ),
});
export type ImportRow = z.infer<typeof importRowSchema>;

export const importRowsQuerySchema = z.object({
  /** `problems`: rows that won't be, or weren't, imported. `changes`: rows that do something. */
  show: z.enum(['all', 'problems', 'changes']).default('all'),
  after: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(500).default(50),
});
export type ImportRowsQuery = z.infer<typeof importRowsQuerySchema>;

/** In file order. Pass `nextAfter` back as `after`; null on the last page. */
export const importRowsResponseSchema = z.object({
  rows: z.array(importRowSchema),
  nextAfter: z.int().nullable(),
});
export type ImportRowsResponse = z.infer<typeof importRowsResponseSchema>;

// Importing the catalogue from a CSV file (ADR 0026): the steps, and the words for them.
import {
  importRowsResponseSchema,
  importSchema,
  MAX_IMPORT_BYTES,
  startImportResponseSchema,
  toCsv,
  type Import,
  type ImportAction,
  type ImportRow,
  type ImportStatus,
} from '@stockroom/shared';
import { api } from './api.ts';
import { putFile } from './upload.ts';

export const IMPORT_STATUS_LABELS: Record<ImportStatus, string> = {
  uploading: 'Not uploaded',
  checking: 'Checking',
  ready: 'Waiting for you',
  applying: 'Importing',
  done: 'Done',
  failed: 'Not usable',
  stopped: 'Stopped',
  cancelled: 'Cancelled',
};

export const IMPORT_ACTION_LABELS: Record<ImportAction, string> = {
  new_product: 'New product',
  new_variant: 'New variant',
  update: 'Update',
  unchanged: 'No change',
  error: 'Problem',
};

/** Why the browser won't even try this file, or null if it may. The API checks again. */
export function checkImportFile(file: { name: string; size: number }): string | null {
  // By name: what browsers call the type of a .csv file depends on the installed programs.
  if (!/\.(csv|tsv|txt)$/i.test(file.name)) {
    return 'Choose a CSV file. In Excel or Google Sheets, save or download the sheet as CSV.';
  }
  if (file.size === 0) return 'This file is empty.';
  if (file.size > MAX_IMPORT_BYTES) return 'Files can be 5 MB at most.';
  return null;
}

/** Uploads the file and has it checked. Nothing in the catalogue changes yet. */
export async function uploadImport(orgId: string, file: File): Promise<Import> {
  const path = `/api/orgs/${orgId}/imports`;
  const started = await api('POST', path, {
    body: { fileName: file.name.slice(-200), size: file.size },
    schema: startImportResponseSchema,
  });
  await putFile(started.upload, file, 'file');
  return api('POST', `${path}/${started.import.id}/check`, { body: {}, schema: importSchema });
}

/** Something is going on: worth asking again soon. */
export const isWorking = (status: ImportStatus) => status === 'checking' || status === 'applying';

/** "3 new products, 1 new variant and 12 updates"; null if the file changes nothing. */
export function changesText({ counts }: Pick<Import, 'counts'>): string | null {
  if (counts === null) return null;
  const some = (count: number, one: string) =>
    count === 0 ? [] : [`${String(count)} ${one}${count === 1 ? '' : 's'}`];
  const parts = [
    ...some(counts.new_product, 'new product'),
    ...some(counts.new_variant, 'new variant'),
    ...some(counts.update, 'update'),
  ];
  if (parts.length === 0) return null;
  return new Intl.ListFormat('en', { type: 'conjunction' }).format(parts);
}

/** "price 5.00 → 6.00", or "price 6.00" for something new. */
export function changeText({ column, from, to }: ImportRow['changes'][number]): string {
  const name = (text: string) => (text === '' ? 'empty' : text);
  return from === null ? `${column} ${to}` : `${column} ${name(from)} → ${name(to)}`;
}

export function problemText({ column, message }: ImportRow['problems'][number]): string {
  return column === null ? message : `${column}: ${message}`;
}

/** Every row with a problem, as a CSV file to work through. */
export async function problemReport(orgId: string, importId: string): Promise<string> {
  const lines = [['row', 'sku', 'column', 'problem']];
  let after: number | null = 0;
  while (after !== null) {
    const query = `show=problems&limit=500&after=${String(after)}`;
    const page: { rows: ImportRow[]; nextAfter: number | null } = await api(
      'GET',
      `/api/orgs/${orgId}/imports/${importId}/rows?${query}`,
      { schema: importRowsResponseSchema },
    );
    for (const { row, sku, problems } of page.rows) {
      for (const p of problems) lines.push([String(row), sku, p.column ?? '', p.message]);
    }
    after = page.nextAfter;
  }
  return toCsv(lines);
}

export const IMPORT_TEMPLATE = toCsv([
  ['sku', 'name', 'variant', 'description', 'price', 'stock', 'status'],
  ['TEE-S', 'T-shirt', 'Small', 'Soft cotton, made to last', '20', '15', 'active'],
  ['TEE-M', 'T-shirt', 'Medium', '', '20', '12', ''],
  ['MUG-1', 'Coffee mug', '', '', '9', '40', 'draft'],
]);

/** Hands the browser a file made here. */
export function downloadCsv(fileName: string, text: string): void {
  // The byte order mark tells Excel that this is UTF-8.
  const url = URL.createObjectURL(new Blob(['﻿', text], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.click();
  URL.revokeObjectURL(url);
}

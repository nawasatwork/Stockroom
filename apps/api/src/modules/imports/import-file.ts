// From the bytes someone uploaded to rows of named cells (ADR 0026). Knows about files, not
// about products: what the cells mean is decided in import-plan.ts.
import {
  IMPORT_COLUMNS,
  importColumnSchema,
  MAX_IMPORT_ROWS,
  type ImportColumn,
} from '@stockroom/shared';
import { CsvError, parse } from 'csv-parse/sync';

/** The whole file can't be used. The message is for the person who uploaded it. */
export class ImportFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImportFileError';
  }
}

export interface FileRow {
  /** As a spreadsheet numbers it: the column names are row 1. */
  row: number;
  /** Trimmed. An empty or missing cell is left out: it changes nothing. */
  cells: Partial<Record<ImportColumn, string>>;
  /** More cells than columns: often a comma inside a text without quotes around it. */
  tooManyCells: boolean;
}

export interface ImportFile {
  ignoredColumns: string[];
  rows: FileRow[];
}

/** Blank lines included, so a file of nothing but line breaks can't fill the memory. */
const MAX_LINES = MAX_IMPORT_ROWS * 4;
/** Excel writes `;` where the comma is the decimal sign; some tools write tabs. */
const DELIMITERS = [',', ';', '\t'] as const;
const MAX_IGNORED_SHOWN = 20;

export function readImportFile(bytes: Uint8Array): ImportFile {
  const text = decode(bytes);
  const [header, ...lines] = readLines(text);
  if (header === undefined) throw new ImportFileError('The file is empty.');
  const { columns, ignoredColumns } = readHeader(header);

  const rows: FileRow[] = [];
  lines.forEach((line, index) => {
    if (line.every((cell) => cell.trim() === '')) return;
    const cells: FileRow['cells'] = {};
    columns.forEach((column, position) => {
      const cell = line[position]?.trim() ?? '';
      if (column !== null && cell !== '') cells[column] = cell;
    });
    const tooManyCells = line.slice(columns.length).some((cell) => cell.trim() !== '');
    rows.push({ row: index + 2, cells, tooManyCells });
  });
  if (rows.length === 0) throw new ImportFileError('The file has no rows below the column names.');
  if (rows.length > MAX_IMPORT_ROWS) throw tooManyRows();
  return { ignoredColumns, rows };
}

/** UTF-8 only. Guessing another encoding would quietly turn "é" into something else. */
function decode(bytes: Uint8Array): string {
  // A ZIP archive, which is what an .xlsx file is.
  if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
    throw new ImportFileError(
      'This is an Excel workbook, not a CSV file. In Excel, use "Save as" and choose "CSV UTF-8".',
    );
  }
  let text: string;
  try {
    // Drops a byte order mark, which Excel writes.
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new ImportFileError(
      'The file is not saved as UTF-8. In Excel, use "Save as" and choose "CSV UTF-8".',
    );
  }
  if (text.includes('\0')) throw new ImportFileError('This is not a text file.');
  return text;
}

function readLines(text: string): string[][] {
  let lines: string[][];
  try {
    lines = parse(text, {
      delimiter: delimiterOf(text),
      // A cell like 5" pipe, without quotes around it.
      relax_quotes: true,
      relax_column_count: true,
      to: MAX_LINES + 1,
    });
  } catch (error) {
    if (!(error instanceof CsvError)) throw error;
    throw new ImportFileError(
      error.code === 'CSV_QUOTE_NOT_CLOSED'
        ? 'A cell starts with a quotation mark (") that is never closed.'
        : `The file can't be read as CSV (${error.code}).`,
    );
  }
  if (lines.length > MAX_LINES) throw tooManyRows();
  return lines;
}

/** The one that finds the most column names we know in the first line. */
function delimiterOf(text: string): string {
  const firstLine = /^[^\r\n]*/.exec(text)?.[0] ?? '';
  const known = (delimiter: string) =>
    firstLine.split(delimiter).filter((name) => columnOf(name.replaceAll('"', '')) !== null).length;
  return DELIMITERS.reduce((best, next) => (known(next) > known(best) ? next : best));
}

function readHeader(header: string[]): {
  columns: (ImportColumn | null)[];
  ignoredColumns: string[];
} {
  const columns = header.map(columnOf);
  if (!columns.includes('sku')) {
    throw new ImportFileError(
      `The first line must name the columns, and one of them must be "sku". Known columns: ${IMPORT_COLUMNS.join(', ')}.`,
    );
  }
  for (const column of IMPORT_COLUMNS) {
    if (columns.filter((c) => c === column).length > 1) {
      throw new ImportFileError(`The column "${column}" is there twice.`);
    }
  }
  const ignoredColumns = header
    .filter((name, position) => columns[position] === null && name.trim() !== '')
    .slice(0, MAX_IGNORED_SHOWN)
    .map((name) => name.trim().slice(0, 50));
  return { columns, ignoredColumns };
}

function columnOf(name: string): ImportColumn | null {
  return importColumnSchema.safeParse(name.trim().toLowerCase()).data ?? null;
}

function tooManyRows(): ImportFileError {
  return new ImportFileError(
    `The file has too many rows. ${MAX_IMPORT_ROWS.toLocaleString('en')} is the most; split it into several files.`,
  );
}

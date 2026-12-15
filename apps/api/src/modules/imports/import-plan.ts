// What each row of an import will do (ADR 0026). Pure: the file's rows and the catalogue as
// it is now go in, one decision per row comes out, and nothing is changed.
import {
  MAX_DESCRIPTION_LENGTH,
  MAX_PRODUCT_NAME_LENGTH,
  MAX_STOCK,
  MAX_VARIANT_TITLE_LENGTH,
  parseMoney,
  productStatusSchema,
  skuSchema,
  toDecimalString,
  type Currency,
  type ImportAction,
  type ImportColumn,
  type ImportRow,
  type ProductStatus,
} from '@stockroom/shared';
import type { FileRow } from './import-file.ts';

export interface KnownVariant {
  productId: string;
  title: string;
  priceMinor: number;
  onHand: number;
  reserved: number;
  archived: boolean;
}

export interface KnownProduct {
  id: string;
  name: string;
  description: string;
  status: ProductStatus;
}

export interface KnownCatalogue {
  /** By lower-case SKU: every variant the file mentions. */
  variants: ReadonlyMap<string, KnownVariant>;
  /** The products of those variants, and those with a name the file gives a new SKU. */
  products: ReadonlyMap<string, KnownProduct>;
}

/** What to write. For a known SKU only what differed at the check; stock is the new total. */
export interface ImportData {
  name?: string;
  description?: string;
  status?: ProductStatus;
  title?: string;
  priceMinor?: number;
  stock?: number;
}

export interface PlannedRow extends Omit<ImportRow, 'result'> {
  /** The product the row belongs to. For a new one, the id it will get. */
  productId: string | null;
  data: ImportData;
}

type Problem = ImportRow['problems'][number];
type Change = ImportRow['changes'][number];

interface Draft {
  source: FileRow;
  values: ImportData;
  key: string;
  known: KnownVariant | undefined;
  problems: Problem[];
  changes: Change[];
  data: ImportData;
  action: ImportAction;
  productId: string | null;
}

const PRODUCT_FIELDS = ['name', 'description', 'status'] as const;
const MAX_SHOWN = 100;

export function planImport(
  rows: readonly FileRow[],
  currency: Currency,
  catalogue: KnownCatalogue,
  newId: () => string,
): PlannedRow[] {
  const drafts = rows.map((source): Draft => {
    const { values, problems } = readCells(source, currency);
    const key = (source.cells.sku ?? '').toLowerCase();
    const known = catalogue.variants.get(key);
    const productId = known?.productId ?? null;
    return {
      ...{ source, values, key, known, problems, productId },
      ...{ changes: [], data: {}, action: 'error' },
    };
  });

  findRepeatedSkus(drafts);
  for (const draft of drafts) checkAgainstShop(draft);
  // From here on only rows without problems count, so one bad row doesn't decide for others.
  const newProducts = findProducts(drafts, catalogue, newId);
  planProductFields(drafts, catalogue);
  for (const draft of drafts) {
    if (draft.problems.length === 0) planVariant(draft, currency, newProducts);
  }

  return drafts.map(({ source, problems, changes, data, action, productId }) => {
    const broken = problems.length > 0;
    const current = productId === null ? undefined : catalogue.products.get(productId)?.name;
    return {
      row: source.row,
      sku: (source.cells.sku ?? '').slice(0, MAX_SHOWN),
      name: (source.cells.name ?? current ?? '').slice(0, MAX_PRODUCT_NAME_LENGTH),
      action: broken ? 'error' : action,
      problems,
      changes: broken ? [] : changes,
      productId: broken ? null : productId,
      data: broken ? {} : data,
    };
  });
}

/** The cells as values, with a message for each that isn't one. */
function readCells(
  { cells, tooManyCells }: FileRow,
  currency: Currency,
): { values: ImportData; problems: Problem[] } {
  const values: ImportData = {};
  const problems: Problem[] = [];
  const problem = (column: ImportColumn | null, message: string) => {
    problems.push({ column, message });
  };
  if (tooManyCells) {
    problem(null, 'More cells than columns. A text with a comma in it needs quotes around it.');
  }

  if (cells.sku === undefined) problem('sku', 'Missing');
  else if (!skuSchema.safeParse(cells.sku).success) {
    problem('sku', 'Use up to 64 letters, digits and . _ - / only');
  }

  const text = (column: ImportColumn, max: number): string | undefined => {
    const value = cells[column];
    if (value === undefined || value.length <= max) return value;
    problem(column, `At most ${max.toLocaleString('en')} characters`);
    return undefined;
  };
  const name = text('name', MAX_PRODUCT_NAME_LENGTH);
  const title = text('variant', MAX_VARIANT_TITLE_LENGTH);
  const description = text('description', MAX_DESCRIPTION_LENGTH);
  if (name !== undefined) values.name = name;
  if (title !== undefined) values.title = title;
  if (description !== undefined) values.description = description;

  if (cells.price !== undefined) {
    const price = parseMoney(cells.price, currency);
    if (price.ok) values.priceMinor = price.minor;
    else problem('price', price.error);
  }
  if (cells.stock !== undefined) {
    const stock = /^\d+$/.test(cells.stock) ? Number(cells.stock) : Number.NaN;
    if (stock <= MAX_STOCK) values.stock = stock;
    else problem('stock', `Enter a whole number from 0 to ${MAX_STOCK.toLocaleString('en')}`);
  }
  if (cells.status !== undefined) {
    const status = productStatusSchema.safeParse(cells.status.toLowerCase());
    if (status.success) values.status = status.data;
    else problem('status', `Use ${productStatusSchema.options.join(', ')}`);
  }
  return { values, problems };
}

/** Which one is right can't be known, so all of them are refused. */
function findRepeatedSkus(drafts: Draft[]): void {
  const bySku = Map.groupBy(
    drafts.filter((draft) => draft.key !== ''),
    (draft) => draft.key,
  );
  for (const same of bySku.values()) {
    if (same.length === 1) continue;
    for (const draft of same) {
      const others = same.filter((other) => other !== draft).map((other) => other.source.row);
      const shown = others.slice(0, 3).map(String).join(', ') + (others.length > 3 ? ', …' : '');
      draft.problems.push({
        column: 'sku',
        message: `Also in row ${shown}. Each SKU can be in the file once.`,
      });
    }
  }
}

function checkAgainstShop({ known, values, source, problems }: Draft): void {
  if (known === undefined) {
    if (source.cells.name === undefined) {
      problems.push({ column: 'name', message: 'Missing. A new SKU needs a name.' });
    }
    if (source.cells.price === undefined) {
      problems.push({ column: 'price', message: 'Missing. A new SKU needs a price.' });
    }
    return;
  }
  if (known.archived) {
    problems.push({ column: 'sku', message: 'This SKU belongs to an archived variant.' });
  }
  if (values.stock !== undefined && values.stock < known.reserved) {
    problems.push({ column: 'stock', message: belowReserved(known.reserved) });
  }
}

export function belowReserved(reserved: number): string {
  return `${String(reserved)} are reserved for pending orders, so the stock can't be lower.`;
}

/**
 * Gives every new SKU its product, by name: one that the file or the shop already has, or
 * a new one that all new SKUs with this name share. Returns the ids of the new ones.
 */
function findProducts(
  drafts: Draft[],
  { products }: KnownCatalogue,
  newId: () => string,
): Set<string> {
  // The names products will have once the file is imported.
  const names = new Map([...products].map(([id, product]) => [id, product.name]));
  for (const { known, values, problems } of drafts) {
    if (known !== undefined && values.name !== undefined && problems.length === 0) {
      names.set(known.productId, values.name);
    }
  }
  const byName = Map.groupBy(names.keys(), (id) => (names.get(id) ?? '').toLowerCase());

  const created = new Map<string, string>();
  for (const draft of drafts) {
    const { known, values, problems } = draft;
    if (known !== undefined || problems.length > 0 || values.name === undefined) continue;
    const nameKey = values.name.toLowerCase();
    const matches = byName.get(nameKey) ?? [];
    if (matches.length > 1) {
      problems.push({
        column: 'name',
        message: 'Several products have this name. Add this variant on the product’s page.',
      });
      continue;
    }
    const productId = matches[0] ?? created.get(nameKey) ?? newId();
    if (matches.length === 0) created.set(nameKey, productId);
    draft.productId = productId;
  }
  return new Set(created.values());
}

/**
 * Name, description and status belong to the product, which can have several rows. The
 * first row that gives a value decides. Another value further down is a mistake: each
 * import would change it back and forth.
 */
function planProductFields(drafts: Draft[], { products }: KnownCatalogue): void {
  const decided = new Map<string, { value: string; row: number }>();
  for (const draft of drafts) {
    const { productId, values, source, problems } = draft;
    if (productId === null || problems.length > 0) continue;
    // For a new SKU, the name only says which product it belongs to.
    const given = PRODUCT_FIELDS.filter(
      (field) => values[field] !== undefined && !(field === 'name' && draft.known === undefined),
    );
    for (const field of given) {
      const earlier = decided.get(`${productId}:${field}`);
      if (earlier !== undefined && earlier.value !== values[field]) {
        const message = `Row ${String(earlier.row)} gives the same product another ${field}.`;
        problems.push({ column: field, message });
      }
    }
    if (problems.length > 0) continue;
    for (const field of given) {
      const key = `${productId}:${field}`;
      const value = values[field];
      if (value === undefined || decided.has(key)) continue;
      decided.set(key, { value, row: source.row });
      const before = products.get(productId)?.[field];
      if (before === value) continue;
      Object.assign(draft.data, { [field]: value });
      draft.changes.push({ column: field, from: shown(before), to: cut(value) });
    }
  }
}

function planVariant(draft: Draft, currency: Currency, newProducts: Set<string>): void {
  const { known, values, data, changes, productId } = draft;
  const money = (minor: number | undefined) =>
    minor === undefined ? undefined : toDecimalString(minor, currency);

  const { title, priceMinor, stock } = values;
  if (title !== undefined && title !== known?.title) {
    data.title = title;
    changes.push({ column: 'variant', from: shown(known?.title), to: title });
  }
  if (priceMinor !== undefined && priceMinor !== known?.priceMinor) {
    data.priceMinor = priceMinor;
    const from = shown(money(known?.priceMinor));
    changes.push({ column: 'price', from, to: toDecimalString(priceMinor, currency) });
  }
  if (stock !== undefined && stock !== known?.onHand) {
    data.stock = stock;
    changes.push({ column: 'stock', from: shown(known?.onHand), to: String(stock) });
  }

  if (known !== undefined) {
    draft.action = changes.length === 0 ? 'unchanged' : 'update';
  } else if (productId !== null && newProducts.delete(productId)) {
    // The first of its rows creates the product; the others add variants to it.
    draft.action = 'new_product';
  } else {
    draft.action = 'new_variant';
  }
}

const cut = (text: string) => (text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN - 1)}…` : text);
const shown = (value: string | number | undefined) =>
  value === undefined ? null : cut(String(value));

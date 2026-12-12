// Helpers for the catalogue pages: reading the list filters from the URL, and summarising a
// product's variants for the list. Kept apart from the components so they can be tested.
import {
  formatMoney,
  LOW_STOCK,
  parseMoney,
  productStatusSchema,
  toDecimalString,
  type Currency,
  type Product,
  type ProductStatus,
  type Role,
} from '@stockroom/shared';

export interface ProductFilters {
  q: string;
  status: ProductStatus | '';
  stock: 'in' | 'low' | 'out' | '';
  sort: 'newest' | 'name';
}

const STOCK_FILTERS = ['in', 'low', 'out'] as const;

/**
 * The list filters from the page's URL (so a filtered list can be bookmarked or shared).
 * Anything unrecognised is ignored rather than sent to the API to be refused.
 */
export function filtersFromSearch(search: URLSearchParams): ProductFilters {
  const status = productStatusSchema.safeParse(search.get('status'));
  const stock = search.get('stock');
  return {
    q: (search.get('q') ?? '').trim().slice(0, 100),
    status: status.success ? status.data : '',
    stock: STOCK_FILTERS.find((s) => s === stock) ?? '',
    sort: search.get('sort') === 'name' ? 'name' : 'newest',
  };
}

/**
 * The page's URL parameters with one filter changed; defaults are left out of the URL.
 * Used by the product and order lists.
 */
export function withFilter(current: URLSearchParams, name: string, value: string): URLSearchParams {
  const next = new URLSearchParams(current);
  if (value === '' || (name === 'sort' && value === 'newest')) next.delete(name);
  else next.set(name, value);
  return next;
}

/** The API query string for one page of the list. Empty filters are left out. */
export function productsApiQuery(filters: ProductFilters, cursor?: string, limit = 25): string {
  const params = new URLSearchParams({ sort: filters.sort, limit: String(limit) });
  if (filters.q !== '') params.set('q', filters.q);
  if (filters.status !== '') params.set('status', filters.status);
  if (filters.stock !== '') params.set('stock', filters.stock);
  if (cursor !== undefined) params.set('cursor', cursor);
  return params.toString();
}

/** Owners and admins change the catalogue; every member adjusts stock (design note, Roles). */
export function canEditCatalogue(role: Role): boolean {
  return role === 'owner' || role === 'admin';
}

/** "$12.00", or "$12.00 – $18.00" when the active variants differ in price. */
export function priceRange(product: Product, currency: Currency, locale?: string): string {
  const prices = activeVariants(product).map((v) => v.priceMinor);
  if (prices.length === 0) return '—';
  const low = Math.min(...prices);
  const high = Math.max(...prices);
  return low === high
    ? formatMoney(low, currency, locale)
    : `${formatMoney(low, currency, locale)} – ${formatMoney(high, currency, locale)}`;
}

export type StockLevel = 'in' | 'low' | 'out';

/** Units available across the active variants, and how that reads in the list. */
export function stockSummary(product: Product): { available: number; level: StockLevel } {
  const variants = activeVariants(product);
  const available = variants.reduce((sum, v) => sum + Math.max(0, v.available), 0);
  if (available === 0) return { available, level: 'out' };
  // Same rule as the API's "low" filter: some variant has 1 to LOW_STOCK available.
  const low = variants.some((v) => v.available > 0 && v.available <= LOW_STOCK);
  return { available, level: low ? 'low' : 'in' };
}

function activeVariants(product: Product) {
  return product.variants.filter((v) => !v.archived);
}

/** A price typed by a person → minor units, or an error to show next to the field. */
export function readPrice(
  text: FormDataEntryValue | null,
  currency: Currency,
): { ok: true; minor: number } | { ok: false; error: string } {
  if (typeof text !== 'string' || text.trim() === '') return { ok: false, error: 'Enter a price' };
  return parseMoney(text, currency);
}

/** A count of units from a number input: empty means 0; anything else is left for zod to judge. */
export function readCount(text: FormDataEntryValue | null): number {
  if (typeof text !== 'string') return Number.NaN;
  return text.trim() === '' ? 0 : Number(text);
}

/** A price in minor units as the text to put back in an input ("19.99", "500" for JPY). */
export function priceInputValue(minor: number, currency: Currency): string {
  return toDecimalString(minor, currency);
}

/**
 * Field errors from a 400 for a create-product request: the API names nested fields
 * "variant.sku"; the form's inputs are called "sku".
 */
export function flattenVariantErrors(errors: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(errors).map(([path, message]) => [path.replace(/^variant\./, ''), message]),
  );
}

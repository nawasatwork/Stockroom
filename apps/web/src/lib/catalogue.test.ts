import type { AuditEvent, Product, Variant } from '@stockroom/shared';
import { describe, expect, it } from 'vitest';
import { describe as describeEvent } from '../pages/org/audit-page.tsx';
import {
  canEditCatalogue,
  filtersFromSearch,
  flattenVariantErrors,
  priceInputValue,
  priceRange,
  productsApiQuery,
  readCount,
  readPrice,
  stockSummary,
  withFilter,
} from './catalogue.ts';

function variant(changes: Partial<Variant>): Variant {
  return {
    id: 'v',
    productId: 'p',
    sku: 'SKU',
    title: '',
    priceMinor: 1000,
    onHand: 10,
    reserved: 0,
    available: 10,
    position: 0,
    archived: false,
    ...changes,
  };
}

function product(variants: Variant[]): Product {
  const at = '2026-12-11T10:00:00.000Z';
  return {
    id: 'p',
    name: 'Mug',
    description: '',
    status: 'active',
    variants,
    images: [],
    createdAt: at,
    updatedAt: at,
  };
}

describe('list filters in the URL', () => {
  it('reads known filters and ignores anything else', () => {
    expect(
      filtersFromSearch(new URLSearchParams('q= blue &status=draft&stock=low&sort=name')),
    ).toEqual({ q: 'blue', status: 'draft', stock: 'low', sort: 'name' });
    expect(
      filtersFromSearch(new URLSearchParams('status=deleted&stock=lots&sort=price&cursor=x')),
    ).toEqual({ q: '', status: '', stock: '', sort: 'newest' });
  });

  it('keeps defaults and empty filters out of the URL', () => {
    const start = new URLSearchParams('q=mug&sort=name');
    expect(withFilter(start, 'sort', 'newest').toString()).toBe('q=mug');
    expect(withFilter(start, 'q', '').toString()).toBe('sort=name');
    expect(withFilter(start, 'stock', 'out').toString()).toBe('q=mug&sort=name&stock=out');
    // The original is not changed.
    expect(start.toString()).toBe('q=mug&sort=name');
  });

  it('builds the API query, with the cursor for later pages', () => {
    const filters = { q: 'blue mug', status: '', stock: 'in', sort: 'name' } as const;
    expect(productsApiQuery(filters)).toBe('sort=name&limit=25&q=blue+mug&stock=in');
    expect(productsApiQuery({ ...filters, q: '', stock: '' }, 'abc_-1', 10)).toBe(
      'sort=name&limit=10&cursor=abc_-1',
    );
  });
});

describe('summaries for the list', () => {
  it('shows one price, or the range of the active variants', () => {
    expect(priceRange(product([variant({})]), 'USD', 'en-US')).toBe('$10.00');
    expect(
      priceRange(
        product([
          variant({ priceMinor: 1500 }),
          variant({ priceMinor: 999 }),
          variant({ priceMinor: 99_999, archived: true }),
        ]),
        'USD',
        'en-US',
      ),
    ).toBe('$9.99 – $15.00');
    expect(priceRange(product([variant({ priceMinor: 1500 })]), 'JPY', 'en-US')).toBe('¥1,500');
  });

  it('adds up what can be sold, using the same "low" rule as the API filter', () => {
    expect(stockSummary(product([variant({ available: 50 })]))).toEqual({
      available: 50,
      level: 'in',
    });
    expect(stockSummary(product([variant({ available: 50 }), variant({ available: 5 })]))).toEqual({
      available: 55,
      level: 'low',
    });
    expect(
      stockSummary(product([variant({ available: 0 }), variant({ available: 9, archived: true })])),
    ).toEqual({ available: 0, level: 'out' });
  });
});

describe('form helpers', () => {
  it('reads prices exactly and explains mistakes', () => {
    expect(readPrice('19.99', 'USD')).toEqual({ ok: true, minor: 1999 });
    expect(readPrice(' 1500 ', 'JPY')).toEqual({ ok: true, minor: 1500 });
    expect(readPrice('', 'USD')).toEqual({ ok: false, error: 'Enter a price' });
    expect(readPrice(null, 'USD')).toEqual({ ok: false, error: 'Enter a price' });
    expect(readPrice('1,000', 'USD').ok).toBe(false);
    expect(readPrice('1.999', 'USD').ok).toBe(false);
  });

  it('puts prices back into inputs as plain decimals', () => {
    expect(priceInputValue(1999, 'USD')).toBe('19.99');
    expect(priceInputValue(5, 'KWD')).toBe('0.005');
    expect(priceInputValue(1500, 'JPY')).toBe('1500');
  });

  it('reads an empty count as zero and leaves the rest to validation', () => {
    expect(readCount('')).toBe(0);
    expect(readCount('12')).toBe(12);
    expect(readCount('1.5')).toBe(1.5);
    expect(readCount(null)).toBeNaN();
  });

  it("maps the API's nested field names onto the form's inputs", () => {
    expect(
      flattenVariantErrors({ name: 'a', 'variant.sku': 'b', 'variant.priceMinor': 'c' }),
    ).toEqual({ name: 'a', sku: 'b', priceMinor: 'c' });
  });

  it('lets owners and admins edit the catalogue', () => {
    expect(['owner', 'admin', 'staff'].map((r) => canEditCatalogue(r as 'owner'))).toEqual([
      true,
      true,
      false,
    ]);
  });
});

describe('audit log lines for the catalogue', () => {
  const event = (action: string, meta: Record<string, unknown>): AuditEvent => ({
    id: 'e',
    action,
    actor: null,
    targetType: 'product',
    targetId: 'p',
    meta,
    ip: '',
    at: '2026-12-11T10:00:00.000Z',
  });

  it.each([
    [
      'product.created',
      { name: 'Mug', sku: 'MUG', priceMinor: 500 },
      'added the product Mug (MUG)',
    ],
    [
      'product.updated',
      { changes: { name: { from: 'a', to: 'b' }, description: 'changed' } },
      'changed a product (name, description)',
    ],
    ['variant.created', { productId: 'p', sku: 'TS-M', priceMinor: 1 }, 'added the variant TS-M'],
    [
      'variant.updated',
      { sku: 'TS-M', changes: { priceMinor: { from: 1, to: 2 }, title: { from: '', to: 'M' } } },
      'changed the variant TS-M (price, name)',
    ],
    ['variant.archived', { productId: 'p', sku: 'TS-M' }, 'archived the variant TS-M'],
    ['product.image_added', { name: 'Mug', size: 10 }, 'added an image to Mug'],
    ['product.image_removed', { name: 'Mug' }, 'removed an image from Mug'],
  ])('%s', (action, meta, expected) => {
    expect(describeEvent(event(action, meta))).toBe(expected);
  });
});

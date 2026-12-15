import { describe, expect, it } from 'vitest';
import type { FileRow } from './import-file.ts';
import {
  planImport,
  type KnownCatalogue,
  type KnownProduct,
  type KnownVariant,
} from './import-plan.ts';

type Cells = FileRow['cells'];

const mug: KnownProduct = { id: 'p-mug', name: 'Mug', description: '', status: 'active' };
const variant = (changes: Partial<KnownVariant> = {}): KnownVariant => ({
  ...{ productId: 'p-mug', title: '', priceMinor: 500, onHand: 10, reserved: 0, archived: false },
  ...changes,
});

const SHOP: KnownCatalogue = {
  products: new Map([[mug.id, mug]]),
  variants: new Map([
    ['mug', variant()],
    ['mug-l', variant({ title: 'Large', reserved: 4 })],
    ['mug-old', variant({ archived: true })],
  ]),
};

function plan(rows: Cells[], catalogue: KnownCatalogue = SHOP) {
  let ids = 0;
  return planImport(
    rows.map((cells, index) => ({ row: index + 2, cells, tooManyCells: false })),
    'USD',
    catalogue,
    () => `new-${String((ids += 1))}`,
  );
}

const problemsOf = (cells: Cells) =>
  plan([cells])[0]?.problems.map(({ column, message }) => `${String(column)}: ${message}`);

describe('rows for SKUs the shop has', () => {
  it('changes only what differs, and nothing for an empty cell', () => {
    const [row] = plan([{ sku: 'MUG', name: 'Mug', price: '6.50', stock: '10' }]);
    expect(row).toMatchObject({
      ...{ action: 'update', productId: 'p-mug', data: { priceMinor: 650 } },
      changes: [{ column: 'price', from: '5.00', to: '6.50' }],
    });
    expect(row?.data).not.toHaveProperty('stock');
    expect(plan([{ sku: 'mug', price: '5', stock: '10' }])[0]?.action).toBe('unchanged');
  });

  it('refuses archived variants and stock below what is reserved', () => {
    expect(problemsOf({ sku: 'MUG-OLD' })).toEqual([
      'sku: This SKU belongs to an archived variant.',
    ]);
    expect(problemsOf({ sku: 'MUG-L', stock: '3' })).toEqual([
      "stock: 4 are reserved for pending orders, so the stock can't be lower.",
    ]);
    expect(plan([{ sku: 'MUG-L', stock: '4' }])[0]?.action).toBe('update');
  });

  it('takes a product’s new name from its first row, and refuses a different one later', () => {
    const rows = plan([
      { sku: 'MUG', name: 'Big mug' },
      { sku: 'MUG-L', name: 'Cup', stock: '7' },
    ]);
    expect(rows.map((r) => r.action)).toEqual(['update', 'error']);
    expect(rows[1]?.problems).toEqual([
      { column: 'name', message: 'Row 2 gives the same product another name.' },
    ]);
    const agreed = plan([
      { sku: 'MUG', name: 'Big mug' },
      { sku: 'MUG-L', name: 'Big mug' },
    ]);
    expect(agreed.map((r) => r.action)).toEqual(['update', 'unchanged']);
  });
});

describe('rows for new SKUs', () => {
  it('makes one product of the rows that share a name', () => {
    const rows = plan([
      { sku: 'TEE-S', name: 'T-shirt', variant: 'S', price: '20', description: 'Cotton' },
      { sku: 'TEE-M', name: 't-shirt', variant: 'M', price: '20', stock: '3', status: 'Active' },
      { sku: 'CAP', name: 'Cap', price: '9' },
    ]);
    expect(rows.map((r) => [r.action, r.productId])).toEqual([
      ['new_product', 'new-1'],
      ['new_variant', 'new-1'],
      ['new_product', 'new-2'],
    ]);
    expect(rows[0]?.data).toEqual({ description: 'Cotton', title: 'S', priceMinor: 2000 });
    // The product's status comes from the first row that has one.
    expect(rows[1]?.data).toEqual({ title: 'M', priceMinor: 2000, stock: 3, status: 'active' });
  });

  it('lets the next good row create the product when the first has a mistake', () => {
    const rows = plan([
      { sku: 'TEE-S', name: 'T-shirt', price: 'twenty' },
      { sku: 'TEE-M', name: 'T-shirt', price: '20' },
    ]);
    expect(rows.map((r) => r.action)).toEqual(['error', 'new_product']);
  });

  it('adds to a product the shop already has under that name', () => {
    expect(plan([{ sku: 'MUG-XL', name: 'mug', price: '8' }])[0]).toMatchObject({
      ...{ action: 'new_variant', productId: 'p-mug' },
      // The name only finds the product; it doesn't rename it.
      data: { priceMinor: 800 },
    });
  });

  it('follows a product that the same file renames', () => {
    const rows = plan([
      { sku: 'CUP', name: 'Cup', price: '8' },
      { sku: 'JUG', name: 'Mug', price: '9' },
      { sku: 'MUG', name: 'Cup' },
    ]);
    expect(rows.map((r) => [r.action, r.productId])).toEqual([
      ['new_variant', 'p-mug'],
      ['new_product', 'new-1'],
      ['update', 'p-mug'],
    ]);
  });

  it('does not choose between two products with the same name', () => {
    const twins: KnownCatalogue = {
      variants: new Map(),
      products: new Map([
        ['a', { ...mug, id: 'a' }],
        ['b', { ...mug, id: 'b' }],
      ]),
    };
    const [row] = plan([{ sku: 'NEW', name: 'Mug', price: '1' }], twins);
    expect(row?.problems[0]?.message).toMatch(/Several products/);
  });
});

describe('mistakes', () => {
  it('names the column of each one, all at once', () => {
    expect(problemsOf({ sku: 'a b', price: '1,50', stock: '-1', status: 'sold' })).toEqual([
      'sku: Use up to 64 letters, digits and . _ - / only',
      'price: Enter an amount like 19.99',
      'stock: Enter a whole number from 0 to 1,000,000',
      'status: Use draft, active, archived',
      'name: Missing. A new SKU needs a name.',
    ]);
    expect(problemsOf({ name: 'x'.repeat(201), price: '1' })).toEqual([
      'sku: Missing',
      'name: At most 200 characters',
    ]);
    expect(problemsOf({ sku: 'NEW' })).toEqual([
      'name: Missing. A new SKU needs a name.',
      'price: Missing. A new SKU needs a price.',
    ]);
    expect(problemsOf({ sku: 'MUG', stock: '1.5' })).toHaveLength(1);
    expect(problemsOf({ sku: 'MUG', stock: '1000001' })).toHaveLength(1);
  });

  it('refuses every row of a SKU that is there twice, ignoring case', () => {
    const rows = plan([
      { sku: 'MUG', price: '6' },
      { sku: 'CAP', name: 'Cap', price: '1' },
      { sku: 'mug' },
    ]);
    expect(rows.map((r) => r.action)).toEqual(['error', 'new_product', 'error']);
    expect(rows[0]?.problems[0]?.message).toContain('row 4');
    expect(rows[0]).toMatchObject({ data: {}, changes: [], productId: null });
  });

  it('refuses a row with more cells than columns', () => {
    const source = { row: 2, cells: { sku: 'MUG', name: 'Mug' }, tooManyCells: true };
    const [row] = planImport([source], 'USD', SHOP, () => 'x');
    expect(row?.problems[0]?.message).toMatch(/quotes around it/);
  });
});

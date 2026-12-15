import type { Import } from '@stockroom/shared';
import { describe, expect, it } from 'vitest';
import {
  changesText,
  changeText,
  checkImportFile,
  IMPORT_TEMPLATE,
  problemText,
} from './imports.ts';

describe('checkImportFile', () => {
  it('goes by the name and size, not the type the browser reports', () => {
    expect(checkImportFile({ name: 'Products.CSV', size: 10 })).toBeNull();
    expect(checkImportFile({ name: 'products.xlsx', size: 10 })).toMatch(/Choose a CSV file/);
    expect(checkImportFile({ name: 'a.csv', size: 0 })).toMatch(/empty/);
    expect(checkImportFile({ name: 'a.csv', size: 5 * 1024 * 1024 + 1 })).toMatch(/5 MB/);
  });
});

describe('changesText', () => {
  const withCounts = (counts: Partial<NonNullable<Import['counts']>>) =>
    changesText({
      counts: { new_product: 0, new_variant: 0, update: 0, unchanged: 9, error: 9, ...counts },
    });

  it('counts what would change, and nothing else', () => {
    expect(withCounts({ new_product: 3, new_variant: 1, update: 12 })).toBe(
      '3 new products, 1 new variant, and 12 updates',
    );
    expect(withCounts({ update: 1 })).toBe('1 update');
    expect(withCounts({})).toBeNull();
    expect(changesText({ counts: null })).toBeNull();
  });
});

describe('row texts', () => {
  it('shows old and new values, and where a problem is', () => {
    expect(changeText({ column: 'price', from: '5.00', to: '6.00' })).toBe('price 5.00 → 6.00');
    expect(changeText({ column: 'price', from: null, to: '6.00' })).toBe('price 6.00');
    expect(changeText({ column: 'variant', from: '', to: 'L' })).toBe('variant empty → L');
    expect(problemText({ column: 'price', message: 'Too large' })).toBe('price: Too large');
    expect(problemText({ column: null, message: 'Too many cells' })).toBe('Too many cells');
  });
});

describe('IMPORT_TEMPLATE', () => {
  it('shows a text with a comma the way it must be written', () => {
    expect(IMPORT_TEMPLATE).toContain('"Soft cotton, made to last"');
  });
});

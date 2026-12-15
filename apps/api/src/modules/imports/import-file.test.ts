import { MAX_IMPORT_ROWS } from '@stockroom/shared';
import { describe, expect, it } from 'vitest';
import { ImportFileError, readImportFile } from './import-file.ts';

const read = (text: string) => readImportFile(new TextEncoder().encode(text));
const refusal = (bytes: Uint8Array | string) => {
  try {
    readImportFile(typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes);
  } catch (error) {
    if (error instanceof ImportFileError) return error.message;
    throw error;
  }
  return 'accepted';
};

describe('reading an import file', () => {
  it('finds the columns by name, in any order and case, and names those it ignores', () => {
    const file = read('Price, SKU ,Colour,name\r\n5.00,MUG,red, Mug \r\n');
    expect(file.ignoredColumns).toEqual(['Colour']);
    expect(file.rows).toEqual([
      { row: 2, cells: { price: '5.00', sku: 'MUG', name: 'Mug' }, tooManyCells: false },
    ]);
  });

  it('reads quoted commas, quotes and line breaks, and numbers rows as a spreadsheet does', () => {
    const file = read('sku,description\nA,"one, ""two""\nthree"\n\n,\nB,5" pipe\n');
    expect(file.rows.map(({ row, cells }) => [row, cells.description])).toEqual([
      [2, 'one, "two"\nthree'],
      // Rows 3 and 4 are blank.
      [5, '5" pipe'],
    ]);
  });

  it.each([
    ['semicolons', 'sku;name;price\nA;Mug, blue;5.00\n'],
    ['tabs', 'sku\tname\tprice\nA\tMug, blue\t5.00\n'],
    ['a byte order mark and quoted names', '﻿"sku","name","price"\nA,"Mug, blue",5.00\n'],
  ])('understands %s', (_what, text) => {
    expect(read(text).rows[0]?.cells).toEqual({ sku: 'A', name: 'Mug, blue', price: '5.00' });
  });

  it('leaves out empty and missing cells, and notices extra ones', () => {
    const { rows } = read('sku,name,stock\nA\nB,,3\nC,Mug, blue,3\nD,Mug,3,,\n');
    expect(rows.map(({ cells, tooManyCells }) => [cells, tooManyCells])).toEqual([
      [{ sku: 'A' }, false],
      [{ sku: 'B', stock: '3' }, false],
      [{ sku: 'C', name: 'Mug', stock: 'blue' }, true],
      [{ sku: 'D', name: 'Mug', stock: '3' }, false],
    ]);
  });

  it('says what is wrong with a file it cannot use', () => {
    expect(refusal('')).toMatch(/empty/);
    expect(refusal('sku,name\n')).toMatch(/no rows/);
    expect(refusal('article,name\nA,Mug\n')).toMatch(/one of them must be "sku"/);
    expect(refusal('sku,price,Price\nA,1,2\n')).toMatch(/"price" is there twice/);
    expect(refusal('sku,name\nA,"Mug\nB,Cup\n')).toMatch(/never closed/);
    expect(refusal('sku\nA\0B\n')).toMatch(/not a text file/);
    // What Excel calls "CSV": é is one byte, which is not UTF-8.
    expect(refusal(Buffer.from('sku,name\nA,Caf\xe9\n', 'latin1'))).toMatch(/CSV UTF-8/);
    expect(refusal(Buffer.from('PK\x03\x04rest of a workbook', 'latin1'))).toMatch(
      /Excel workbook/,
    );
  });

  it('limits the rows, and the blank lines between them', () => {
    const rows = (count: number) => `sku\n${'A\n'.repeat(count)}`;
    expect(read(rows(MAX_IMPORT_ROWS)).rows).toHaveLength(MAX_IMPORT_ROWS);
    expect(refusal(rows(MAX_IMPORT_ROWS + 1))).toMatch(/5,000 is the most/);
    expect(refusal(`sku\nA${'\n'.repeat(1_000_000)}`)).toMatch(/too many rows/);
  });
});

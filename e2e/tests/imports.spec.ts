import { readFile } from 'node:fs/promises';
import { expect, newPerson, signIn, signUp, test, verifyEmail } from '../support/test.ts';

const csv = (name: string, ...lines: string[]) => ({
  ...{ name, mimeType: 'text/csv' },
  buffer: Buffer.from(`${lines.join('\r\n')}\r\n`),
});

test('an owner imports a file with mistakes, corrects it, and imports it again', async ({
  page,
}) => {
  const owner = newPerson('Owner');
  await signUp(page, owner);
  await verifyEmail(page, owner);
  await signIn(page, owner);
  await page.getByLabel('Name').fill(`Imports ${owner.name.split(' ')[1] ?? ''}`);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await page.getByRole('link', { name: 'Import' }).click();
  const file = page.getByLabel('Choose file');

  // The template is a file that can be imported as it is.
  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download a template' }).click();
  const template = await readFile(await (await downloading).path());
  expect(template.toString()).toContain('sku,name,variant');

  // Not a CSV file: refused in the browser. One without SKUs: refused by the check.
  await file.setInputFiles({ ...csv('products.xlsx', 'x'), mimeType: 'application/zip' });
  await expect(page.getByText('Choose a CSV file.', { exact: false }).last()).toBeVisible();
  await file.setInputFiles(csv('wrong.csv', 'article,price', 'A,1'));
  await expect(page.getByText(/one of them must be "sku"/)).toBeVisible();
  await page.getByRole('link', { name: '← Import products' }).click();

  // Two good rows and a bad one. Nothing changes before it is confirmed.
  const tee = 'TEE-S,T-shirt,Small,20,15,active';
  const mug = 'MUG-1,Coffee mug,,9,40,active';
  const header = 'sku,name,variant,price,stock,status';
  await file.setInputFiles(csv('spring.csv', header, tee, 'TEE-M,T-shirt,Medium,20 USD,12,', mug));
  await expect(page.getByText('Ready to import: 2 new products.')).toBeVisible();
  const rows = page.getByRole('region', { name: 'Rows' });
  const bad = rows.getByRole('row', { name: /TEE-M/ });
  await expect(bad).toContainText('price: Enter an amount like 19.99');

  const reporting = page.waitForEvent('download');
  await rows.getByRole('button', { name: 'Download problems' }).click();
  const report = await readFile(await (await reporting).path());
  expect(report.toString()).toContain('3,TEE-M,price,Enter an amount like 19.99');

  await page.getByRole('button', { name: 'Import 2 rows' }).click();
  await expect(page.getByText('2 rows imported.')).toBeVisible();

  // Corrected: only the missing variant is left to add.
  await page.getByRole('link', { name: '← Import products' }).click();
  await file.setInputFiles(csv('spring-2.csv', header, tee, 'TEE-M,T-shirt,Medium,20,12,', mug));
  await expect(page.getByText('Ready to import: 1 new variant.')).toBeVisible();
  await page.getByRole('button', { name: 'Import 1 row' }).click();
  await expect(page.getByText('1 row imported.')).toBeVisible();

  await page.getByRole('link', { name: 'Go to the products' }).click();
  await expect(page).toHaveURL(/\/products$/);
  await expect(page.getByLabel('Search')).toBeVisible();
  await expect(page.getByRole('row', { name: /T-shirt/ })).toContainText('27 available');
  await expect(page.getByRole('row', { name: /T-shirt/ })).toContainText('2 variants');
  await page.getByRole('link', { name: 'Audit log' }).click();
  await expect(page.getByText('imported spring.csv (2 new products)')).toBeVisible();
});

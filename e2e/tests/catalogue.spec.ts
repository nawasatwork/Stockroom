import { expect, newPerson, signIn, signUp, test, verifyEmail } from '../support/test.ts';

test('an owner builds a catalogue, adjusts stock and finds products', async ({ page }) => {
  const owner = newPerson('Owner');
  await signUp(page, owner);
  await verifyEmail(page, owner);
  await signIn(page, owner);
  await page.getByLabel('Name').fill(`Mugs ${owner.name.split(' ')[1] ?? ''}`);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  // A shop opens on its products.
  await expect(page).toHaveURL(/\/products$/);
  await expect(page.getByText('No products yet.')).toBeVisible();

  // A new product. A price with a comma is refused before anything is sent.
  await page.getByRole('link', { name: 'New product' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Enamel Mug');
  await page.getByLabel('Status').selectOption('active');
  await page.getByLabel('SKU').fill('MUG-1');
  await page.getByLabel('Price (USD)').fill('12,50');
  await page.getByLabel('Opening stock').fill('3');
  await page.getByRole('button', { name: 'Create product' }).click();
  await expect(page.getByText('Enter an amount like 19.99')).toBeVisible();
  await page.getByLabel('Price (USD)').fill('12.50');
  await page.getByRole('button', { name: 'Create product' }).click();

  await expect(page.getByRole('heading', { name: 'Enamel Mug' })).toBeVisible();
  const first = page.getByRole('row').filter({ hasText: 'MUG-1' });
  await expect(first).toContainText('$12.50');

  // A second variant; its SKU must not clash with the first, whatever the case.
  await page.getByRole('button', { name: 'Add variant' }).click();
  const form = page.getByRole('form', { name: 'New variant' });
  await form.getByLabel('SKU').fill('mug-1');
  await form.getByLabel('Variant name').fill('Large');
  await form.getByLabel('Price (USD)').fill('15');
  await form.getByRole('button', { name: 'Add variant' }).click();
  await expect(form.getByText('Another product or variant already uses this SKU')).toBeVisible();
  await form.getByLabel('SKU').fill('MUG-2');
  await form.getByRole('button', { name: 'Add variant' }).click();
  await expect(page.getByRole('row').filter({ hasText: 'MUG-2' })).toContainText('$15.00');

  // Stock never goes below zero; every change is in the history, with its reason.
  await page.getByRole('button', { name: 'Adjust stock of MUG-1' }).click();
  const stock = page.getByRole('form', { name: 'Adjust stock of MUG-1' });
  await stock.getByLabel('Change').selectOption('remove');
  await stock.getByLabel('Quantity').fill('5');
  await stock.getByLabel('Reason').fill('Damaged');
  await stock.getByRole('button', { name: 'Save adjustment' }).click();
  await expect(stock.getByText("can't remove 5")).toBeVisible();
  await stock.getByLabel('Quantity').fill('2');
  await stock.getByRole('button', { name: 'Save adjustment' }).click();
  const history = page.getByRole('region', { name: 'Stock history of MUG-1' });
  await expect(history.getByRole('listitem').first()).toContainText('-2 Adjustment: Damaged');
  await expect(history.getByRole('listitem').nth(1)).toContainText('+3 Adjustment: Opening stock');
  await expect(first.getByRole('cell').nth(5)).toHaveText('1');

  // Archive a variant (the browser asks first).
  page.once('dialog', (dialog) => void dialog.accept());
  await page.getByRole('button', { name: 'Archive MUG-2' }).click();
  await expect(page.getByRole('row').filter({ hasText: 'MUG-2' })).toContainText('(archived)');

  // The list: search by the start of a word, filter by stock.
  await page.getByRole('link', { name: '← Products' }).click();
  await page.getByLabel('Search').fill('enam');
  await expect(page).toHaveURL(/q=enam/);
  const row = page.getByRole('row').filter({ hasText: 'Enamel Mug' });
  await expect(row).toContainText('$12.50');
  await expect(row).toContainText('1 available (low)');
  await page.getByLabel('Stock').selectOption('out');
  await expect(page.getByText('No products match these filters.')).toBeVisible();
  // Filters live in the URL, so they survive a reload.
  await page.reload();
  await expect(page.getByLabel('Search')).toHaveValue('enam');
  await expect(page.getByLabel('Stock')).toHaveValue('out');

  // The audit log, and the currency is now locked.
  await page.getByRole('link', { name: 'Audit log' }).click();
  await expect(page.getByText('added the product Enamel Mug (MUG-1)')).toBeVisible();
  await expect(page.getByText('archived the variant MUG-2')).toBeVisible();
  await page.getByRole('link', { name: 'Settings' }).click();
  await page.getByLabel('Currency').selectOption('EUR');
  await page.getByRole('button', { name: 'Save settings' }).click();
  await expect(page.getByRole('alert')).toContainText('The shop has products');
});

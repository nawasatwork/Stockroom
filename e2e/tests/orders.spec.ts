import { expect, newPerson, signIn, signUp, test, verifyEmail } from '../support/test.ts';

test('staff enter a phone order, which holds stock and moves through its statuses', async ({
  page,
}) => {
  const owner = newPerson('Owner');
  await signUp(page, owner);
  await verifyEmail(page, owner);
  await signIn(page, owner);
  await page.getByLabel('Name').fill(`Teapots ${owner.name.split(' ')[1] ?? ''}`);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page).toHaveURL(/\/products$/);

  // Two teapots in stock.
  await page.getByRole('link', { name: 'New product' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Cast Iron Teapot');
  await page.getByLabel('Status').selectOption('active');
  await page.getByLabel('SKU').fill('POT-1');
  await page.getByLabel('Price (USD)').fill('30');
  await page.getByLabel('Opening stock').fill('2');
  await page.getByRole('button', { name: 'Create product' }).click();
  await expect(page.getByRole('heading', { name: 'Cast Iron Teapot' })).toBeVisible();

  // A new order asking for three: the API refuses, names the line, and holds nothing.
  await page.getByRole('link', { name: 'Orders' }).click();
  await expect(page.getByText('No orders yet.')).toBeVisible();
  await page.getByRole('link', { name: 'New order' }).click();
  await page.getByLabel('Find products').fill('teapot');
  await page.getByRole('button', { name: 'Add POT-1' }).click();
  await page.getByLabel('Quantity of POT-1').fill('3');
  await expect(page.getByText('Only 2 available when added')).toBeVisible();
  await page.getByLabel('Name', { exact: true }).fill('Phone Customer');
  await page.getByRole('button', { name: 'Place order' }).click();
  await expect(page.getByText('Some items no longer have enough stock.')).toBeVisible();
  await expect(page.getByText('Only 2 available', { exact: true })).toBeVisible();

  // Two it is: the order is placed and its stock held for a week.
  await page.getByLabel('Quantity of POT-1').fill('2');
  await expect(page.getByRole('row', { name: 'Total $60.00' })).toBeVisible();
  await page.getByRole('button', { name: 'Place order' }).click();
  await expect(page.getByRole('heading', { name: 'Order #1001' })).toBeVisible();
  await expect(page.getByText('Awaiting payment')).toBeVisible();
  await expect(page.getByText(/Stock is held until/)).toBeVisible();
  await expect(page.getByText('No email given')).toBeVisible();

  // Paid with a note, then fulfilled.
  await page.getByLabel('Note (optional)').fill('Paid by card over the phone');
  await page.getByRole('button', { name: 'Mark paid' }).click();
  await expect(page.getByText('Order marked paid.')).toBeVisible();
  await expect(page.getByText('Paid by card over the phone')).toBeVisible();
  await page.getByRole('button', { name: 'Mark fulfilled' }).click();
  await expect(page.getByText('Order marked fulfilled.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Mark paid' })).toHaveCount(0);

  // Sold: nothing is left to sell.
  await page.getByRole('link', { name: 'Products' }).click();
  await expect(page.getByRole('row').filter({ hasText: 'Cast Iron Teapot' })).toContainText(
    'Out of stock',
  );

  // A refund after fulfilment asks first, and leaves stock alone (the goods have left).
  await page.getByRole('link', { name: 'Orders' }).click();
  // By its placeholder: the products page's own "Search" box can still be on screen for a
  // moment after the click.
  await page.getByPlaceholder('Order number or customer email').fill('#1001');
  await expect(page).toHaveURL(/q=%231001/);
  await page.getByRole('link', { name: '#1001' }).click();
  page.once('dialog', (dialog) => void dialog.accept());
  await page.getByRole('button', { name: 'Refund order' }).click();
  await expect(page.getByText('Order marked refunded.')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Change status' })).toHaveCount(0);

  // The list filters by status, and the audit log has each step.
  await page.getByRole('link', { name: '← Orders' }).click();
  const status = page.getByRole('group', { name: 'Status' });
  await status.getByRole('button', { name: 'Refunded' }).click();
  await expect(status.getByRole('button', { name: 'Refunded' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page).toHaveURL(/status=refunded/);
  await expect(page.getByRole('rowgroup', { name: 'Today', exact: true })).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: '#1001' })).toContainText('Refunded');
  await page.getByRole('link', { name: 'Audit log' }).click();
  await expect(page.getByText('placed order #1001')).toBeVisible();
  await expect(
    page.getByText(
      'changed order #1001 from awaiting payment to paid (Paid by card over the phone)',
    ),
  ).toBeVisible();
  await expect(page.getByText('changed order #1001 from fulfilled to refunded')).toBeVisible();
});

import { expect, newPerson, signIn, signUp, test, verifyEmail } from '../support/test.ts';

test('a customer orders from the public shop, and follows the order as the shop handles it', async ({
  page,
  newVisitor,
}) => {
  const owner = newPerson('Owner');
  await signUp(page, owner);
  await verifyEmail(page, owner);
  await signIn(page, owner);
  await page.getByLabel('Name').fill(`Kettles ${owner.name.split(' ')[1] ?? ''}`);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page).toHaveURL(/\/products$/);

  // One kettle for sale (two in stock) and a draft that must stay hidden.
  for (const [name, sku, status] of [
    ['Copper Kettle', 'KET-1', 'active'],
    ['Secret Prototype', 'PROTO-1', 'draft'],
  ] as const) {
    await page.getByRole('link', { name: 'New product' }).click();
    await page.getByLabel('Name', { exact: true }).fill(name);
    await page.getByLabel('Status').selectOption(status);
    await page.getByLabel('SKU').fill(sku);
    await page.getByLabel('Price (USD)').fill('45');
    await page.getByLabel('Opening stock').fill('2');
    await page.getByRole('button', { name: 'Create product' }).click();
    await expect(page.getByRole('heading', { name })).toBeVisible();
    await page.getByRole('link', { name: '← Products' }).click();
  }

  // The public link is on the settings page; the shop isn't open yet.
  await page.getByRole('link', { name: 'Settings' }).click();
  const link = page.getByRole('link', { name: /\/shop\// });
  const shopPath = new URL((await link.textContent()) ?? '').pathname;
  const customer = await newVisitor();
  await customer.goto(shopPath);
  await expect(
    customer.getByText("This shop doesn't exist or isn't open right now."),
  ).toBeVisible();

  await page.getByLabel('Shop is open').check();
  await page.getByRole('button', { name: 'Save settings' }).click();
  await expect(page.getByText('Settings saved.')).toBeVisible();

  // Open: the active product with its availability, never the draft.
  await customer.reload();
  const kettle = customer.getByRole('article', { name: 'Copper Kettle' });
  await expect(kettle).toContainText('$45.00');
  await expect(kettle).toContainText('Only 2 left');
  await expect(customer.getByText('Secret Prototype')).toHaveCount(0);
  await kettle.getByRole('button', { name: 'Add Copper Kettle to cart' }).click();
  await customer.getByRole('link', { name: 'Cart (1)' }).click();

  // Three is more than there is: refused on the line, nothing held.
  await customer.getByLabel('Quantity of Copper Kettle').fill('3');
  await customer.getByLabel('Name').fill('Grace Customer');
  await customer.getByLabel('Email').fill('grace@example.com');
  await customer.getByRole('button', { name: 'Place order' }).click();
  await expect(customer.getByText('Some items no longer have enough stock.')).toBeVisible();
  await expect(customer.getByText('Only 2 available', { exact: true })).toBeVisible();

  // Two it is.
  await customer.getByLabel('Quantity of Copper Kettle').fill('2');
  await expect(customer.getByRole('row', { name: 'Total $90.00' })).toBeVisible();
  await customer.getByRole('button', { name: 'Place order' }).click();
  await expect(customer.getByRole('heading', { name: /Order #1001/ })).toBeVisible();
  await expect(customer.getByText('Awaiting payment')).toBeVisible();
  await expect(
    customer.getByText('Grace Customer (g•••@example.com)', { exact: false }),
  ).toBeVisible();
  await expect(customer.getByRole('link', { name: 'Cart' })).toBeVisible();

  // The address is the customer's way back: it still works after a reload.
  await customer.reload();
  await expect(customer.getByRole('heading', { name: /Order #1001/ })).toBeVisible();

  // The shop sees the order with the customer's email, and takes payment.
  await page.getByRole('link', { name: 'Orders' }).click();
  await expect(page.getByRole('row').filter({ hasText: '#1001' })).toContainText(
    'grace@example.com',
  );
  await page.getByRole('link', { name: '#1001' }).click();
  await page.getByRole('button', { name: 'Mark paid' }).click();
  await expect(page.getByText('Order marked paid.')).toBeVisible();

  // The customer's page follows, and the kettle is gone from the shop.
  await customer.reload();
  await expect(customer.getByText('Paid. The shop is preparing your order.')).toBeVisible();
  await customer.getByRole('link', { name: 'Back to the shop' }).click();
  await expect(customer.getByRole('article', { name: 'Copper Kettle' })).toContainText('Sold out');
});

import { expectEmail, linkFromEmail } from '../support/mailpit.ts';
import { expect, newPerson, signIn, signUp, test, verifyEmail } from '../support/test.ts';

// The API runs with PAYMENTS_PROVIDER=simulated (playwright.config.ts), as production does:
// checkout goes through the demo payment page.
test('a customer orders and pays in the public shop, and the shop refunds the payment', async ({
  page,
  newVisitor,
}) => {
  // Two people, a shop set up from scratch, a payment and a refund: longer than most.
  test.slow();
  const owner = newPerson('Owner');
  const graceEmail = newPerson('Grace').email;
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
  await kettle.getByRole('button', { name: 'Add to cart: Copper Kettle' }).click();
  await customer.getByRole('link', { name: 'Cart 1 item' }).click();

  // Three is more than there is: refused on the line, nothing held.
  await customer.getByLabel('Quantity of Copper Kettle').fill('3');
  await customer.getByLabel('Name').fill('Grace Customer');
  await customer.getByLabel('Email').fill(graceEmail);
  await customer.getByRole('button', { name: 'Place order and pay' }).click();
  await expect(customer.getByText('Some items no longer have enough stock.')).toBeVisible();
  await expect(customer.getByText('Only 2 available', { exact: true })).toBeVisible();

  // Two it is: the order is placed, and the customer is on the (demo) payment page.
  await customer.getByLabel('Quantity of Copper Kettle').fill('2');
  await expect(customer.getByRole('row', { name: 'Total $90.00' })).toBeVisible();
  await customer.getByRole('button', { name: 'Place order and pay' }).click();
  await expect(customer.getByRole('heading', { name: 'Demo payment' })).toBeVisible();
  await expect(customer.getByText('This page closes in')).toBeVisible();

  // A declined card changes nothing; paying works.
  await customer.getByRole('button', { name: 'Decline' }).click();
  await expect(customer.getByText('Declined, as a card can be.')).toBeVisible();
  await customer.getByRole('button', { name: 'Pay $90.00' }).click();

  // Back at the order, found again with the token this browser kept, and already paid.
  await expect(customer.getByRole('heading', { name: /Order #1001/ })).toBeVisible();
  await expect(customer.getByText('Paid. The shop is preparing your order.')).toBeVisible();
  await expect(
    customer.getByText('Grace Customer (e•••@shop.example)', { exact: false }),
  ).toBeVisible();
  // The address is the customer's way back: it still works after a reload.
  await customer.reload();
  await expect(customer.getByRole('heading', { name: /Order #1001/ })).toBeVisible();
  const orderUrl = customer.url();

  // The same private link is in their inbox, and opens the order in another browser.
  expect(await linkFromEmail(graceEmail, /^Order #1001 received$/)).toBe(orderUrl);
  await expectEmail(graceEmail, /^Order #1001 paid$/);
  const otherBrowser = await newVisitor();
  await otherBrowser.goto(orderUrl);
  await expect(otherBrowser.getByRole('heading', { name: /Order #1001/ })).toBeVisible();

  // The shop sees it paid online, with no way to mark it paid by hand.
  await page.getByRole('link', { name: 'Orders' }).click();
  await expect(page.getByRole('row').filter({ hasText: '#1001' })).toContainText(graceEmail);
  await page.getByRole('link', { name: '#1001' }).click();
  const payment = page.getByRole('region', { name: 'Payment' });
  await expect(payment).toContainText('Paid online');
  await expect(page.getByRole('button', { name: 'Mark paid' })).toHaveCount(0);

  // The kettles are sold...
  await customer.getByRole('link', { name: 'Back to the shop' }).click();
  await expect(customer.getByRole('article', { name: 'Copper Kettle' })).toContainText('Sold out');

  // ...until the owner refunds the payment: the money goes back, and so does the stock.
  page.once('dialog', (dialog) => void dialog.accept());
  await page.getByRole('button', { name: 'Refund payment' }).click();
  await expect(page.getByText('Order marked refunded.')).toBeVisible();
  await expect(payment).toContainText('Refunded');
  await expectEmail(graceEmail, /^Order #1001 refunded$/);
  await customer.goto(orderUrl);
  await expect(
    customer.getByText('This order was refunded to your original payment'),
  ).toBeVisible();
  await customer.getByRole('link', { name: 'Back to the shop' }).click();
  await expect(customer.getByRole('article', { name: 'Copper Kettle' })).toContainText(
    'Only 2 left',
  );
});

test('a customer who cancels on the payment page gets nothing charged and the stock comes back', async ({
  page,
  newVisitor,
}) => {
  test.slow();
  const owner = newPerson('Owner');
  await signUp(page, owner);
  await verifyEmail(page, owner);
  await signIn(page, owner);
  await page.getByLabel('Name').fill(`Teapots ${owner.name.split(' ')[1] ?? ''}`);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page).toHaveURL(/\/products$/);
  await page.getByRole('link', { name: 'New product' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Blue Teapot');
  await page.getByLabel('Status').selectOption('active');
  await page.getByLabel('SKU').fill('TEA-1');
  await page.getByLabel('Price (USD)').fill('30');
  await page.getByLabel('Opening stock').fill('1');
  await page.getByRole('button', { name: 'Create product' }).click();
  await expect(page.getByRole('heading', { name: 'Blue Teapot' })).toBeVisible();
  await page.getByRole('link', { name: 'Settings' }).click();
  await page.getByLabel('Shop is open').check();
  await page.getByRole('button', { name: 'Save settings' }).click();
  await expect(page.getByText('Settings saved.')).toBeVisible();
  const shopLink = page.getByRole('link', { name: /\/shop\// });
  const shopPath = new URL((await shopLink.textContent()) ?? '').pathname;

  const customer = await newVisitor();
  await customer.goto(shopPath);
  await expect(customer.getByText('Payments are simulated')).toBeVisible();
  await customer
    .getByRole('article', { name: 'Blue Teapot' })
    .getByRole('button', { name: 'Add to cart: Blue Teapot' })
    .click();
  await customer.getByRole('link', { name: 'Cart 1 item' }).click();
  await customer.getByLabel('Name').fill('Ola Customer');
  await customer.getByLabel('Email').fill('ola@example.com');
  await customer.getByRole('button', { name: 'Place order and pay' }).click();
  await expect(customer.getByRole('heading', { name: 'Demo payment' })).toBeVisible();

  // The only teapot is held while the customer is on the payment page.
  const visitor = await newVisitor();
  await visitor.goto(shopPath);
  await expect(visitor.getByRole('article', { name: 'Blue Teapot' })).toContainText('Sold out');

  await customer.getByRole('button', { name: 'Cancel payment' }).click();
  await expect(
    customer.getByText('The payment window closed before the order was paid'),
  ).toBeVisible();
  await expect(customer.getByText('Cancelled', { exact: true })).toBeVisible();

  // Released at once, not 40 minutes later.
  await visitor.reload();
  await expect(visitor.getByRole('article', { name: 'Blue Teapot' })).toContainText('Only 1 left');
});

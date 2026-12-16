// A shop gives another program a key, the program reads the shop's data with it, and the
// key stops working when it is revoked.
import { expect, newPerson, signIn, signUp, test, verifyEmail } from '../support/test.ts';

test('an owner makes an API key, a program uses it, and revoking ends that', async ({
  page,
  playwright,
  baseURL,
}) => {
  test.slow();
  const owner = newPerson('Owner');
  await signUp(page, owner);
  await verifyEmail(page, owner);
  await signIn(page, owner);
  await page.getByLabel('Name').fill(`Keys ${owner.name.split(' ')[1] ?? ''}`);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page).toHaveURL(/\/products$/);
  await page.getByRole('link', { name: 'New product' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Door Key');
  await page.getByLabel('Status').selectOption('active');
  await page.getByLabel('SKU').fill('KEY-1');
  await page.getByLabel('Price (USD)').fill('3.25');
  await page.getByLabel('Opening stock').fill('40');
  await page.getByRole('button', { name: 'Create product' }).click();
  await expect(page.getByRole('heading', { name: 'Door Key' })).toBeVisible();

  // Mistakes are explained, and nothing is chosen for the owner.
  await page.getByRole('link', { name: 'API keys' }).click();
  await page.getByRole('button', { name: 'Make key' }).click();
  await expect(page.getByText('Enter a name')).toBeVisible();
  await expect(page.getByText('Choose at least one permission')).toBeVisible();
  await page.getByLabel('Name', { exact: true }).fill('Stock display');
  await page.getByLabel('Read products').check();
  await page.getByRole('button', { name: 'Make key' }).click();
  const secret = (await page.getByText(/^srk_\w{38}$/).textContent()) ?? '';
  const row = page.getByRole('listitem').filter({ hasText: 'Stock display' });
  await expect(row).toContainText('never used');

  // Another program: no browser, no cookies, only the key.
  const program = await playwright.request.newContext({
    ...(baseURL === undefined ? {} : { baseURL }),
    extraHTTPHeaders: { Authorization: `Bearer ${secret}` },
  });
  try {
    const stock = await program.get('/api/v1/variants?sku=key-1');
    expect(stock.status()).toBe(200);
    expect(await stock.json()).toMatchObject({
      data: [{ sku: 'KEY-1', available: 40, priceMinor: 325 }],
    });
    expect(stock.headers()['x-ratelimit-remaining']).toBe('59');
    expect((await program.get('/api/v1/orders')).status()).toBe(403);

    // After a reload the key itself is gone from the page.
    await page.reload();
    await expect(row).toContainText('last used about');
    await expect(page.getByText(secret)).toHaveCount(0);

    page.once('dialog', (dialog) => void dialog.accept());
    await page.getByRole('button', { name: 'Revoke Stock display' }).click();
    await expect(row).toHaveCount(0);
    expect((await program.get('/api/v1/variants?sku=KEY-1')).status()).toBe(401);
  } finally {
    await program.dispose();
  }

  await page.getByRole('link', { name: 'Audit log' }).click();
  await expect(page.getByText(/made the API key "Stock display"/)).toBeVisible();
  await expect(page.getByText(/revoked the API key "Stock display"/)).toBeVisible();
});

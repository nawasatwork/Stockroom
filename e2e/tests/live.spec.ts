// Live updates (ADR 0025): orders appear and change on screen without a reload, and two
// tabs of one browser share one stream.
import { expect, newPerson, signIn, signUp, test, verifyEmail } from '../support/test.ts';

// Well under the 30 seconds that a page without a stream takes.
const SOON = { timeout: 8_000 };

test('a new order appears by itself, and so does what a colleague does with it', async ({
  page,
  context,
}) => {
  test.slow();
  const owner = newPerson('Owner');
  await signUp(page, owner);
  await verifyEmail(page, owner);
  await signIn(page, owner);
  await page.getByLabel('Name').fill(`Lamps ${owner.name.split(' ')[1] ?? ''}`);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page).toHaveURL(/\/products$/);
  await page.getByRole('link', { name: 'New product' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Desk Lamp');
  await page.getByLabel('Status').selectOption('active');
  await page.getByLabel('SKU').fill('LAMP-1');
  await page.getByLabel('Price (USD)').fill('40');
  await page.getByLabel('Opening stock').fill('5');
  await page.getByRole('button', { name: 'Create product' }).click();
  await expect(page.getByRole('heading', { name: 'Desk Lamp' })).toBeVisible();

  // The first tab watches the orders.
  await page.getByRole('link', { name: 'Orders' }).click();
  await expect(page.getByText('No orders yet.')).toBeVisible();
  await expect(page.getByText('Live', { exact: true })).toBeVisible(SOON);
  await page.evaluate(() => {
    document.title = 'never reloaded';
  });

  // A second tab enters one.
  const second = await context.newPage();
  const streams: string[] = [];
  second.on('request', (request) => {
    if (request.method() === 'GET' && request.url().includes('/stream')) {
      streams.push(request.url());
    }
  });
  await second.goto(`${page.url()}/new`);
  await second.getByLabel('Find products').fill('lamp');
  await second.getByRole('button', { name: 'Add LAMP-1' }).click();
  await second.getByLabel('Name', { exact: true }).fill('Phone Customer');
  await second.getByRole('button', { name: 'Place order' }).click();
  await expect(second.getByRole('heading', { name: 'Order #1001' })).toBeVisible();

  const row = page.getByRole('row').filter({ hasText: '#1001' });
  await expect(row).toContainText('Phone Customer', SOON);
  await second.getByRole('button', { name: 'Mark paid' }).click();
  await expect(row).toContainText('Paid', SOON);

  // The page of one order follows along too, and keeps a note that is being typed.
  await row.getByRole('link', { name: '#1001' }).click();
  await page.getByLabel('Note (optional)').fill('half a note');
  await second.getByRole('button', { name: 'Mark fulfilled' }).click();
  await expect(page.getByRole('button', { name: 'Mark fulfilled' })).toHaveCount(0, SOON);
  await expect(page.getByLabel('Note (optional)')).toHaveValue('half a note');
  expect(await page.title()).toBe('never reloaded');

  // The second tab was live all along, on the first one's stream. When that tab goes, it
  // connects itself.
  await expect(second.getByText('Live', { exact: true })).toBeVisible();
  expect(streams).toEqual([]);
  await page.close();
  await expect.poll(() => streams.length, SOON).toBeGreaterThan(0);
  await expect(second.getByText('Live', { exact: true })).toBeVisible(SOON);
});

// The public demo (ADR 0030), as a visitor meets it: one click from the front page, a real
// looking shop with masked customers, every button there but nothing changes, and an order
// bought in the demo shop arrives on the orders page. The demo is built by the real seed
// before the API starts (playwright.config.ts).
import { expect, test } from '../support/test.ts';

test('a visitor looks around the demo, buys something, and sees it arrive', async ({
  page,
  context,
}) => {
  test.slow();
  await page.goto('/');
  await page.getByRole('button', { name: 'Look around the demo' }).click();

  // Straight into Demo Shop's orders, a week of them, grouped by day.
  await expect(page).toHaveURL(/\/orgs\/[^/]+\/orders$/);
  const banner = page.getByRole('region', { name: 'About the demo' });
  await expect(banner).toContainText("You're looking around the demo");
  await expect(page.getByRole('heading', { name: 'Demo Shop' })).toBeVisible();
  // At least the 19 sample orders (other tests may have bought more).
  await expect(page.getByRole('link', { name: /^#\d+$/ }).nth(18)).toBeVisible();
  // No live stream for visitors: the page says it checks every 30 seconds.
  await expect(page.getByText('Updates every 30 seconds')).toBeVisible();
  // Customers are initials, and nobody's email is on the page.
  await expect(page.getByText(/^[A-Z]\. [A-Z]\.$/).first()).toBeVisible();
  await expect(page.getByText(/@/)).toHaveCount(0);
  // The Devices page would show the other visitors, so there is no link to it.
  await expect(page.getByRole('link', { name: 'Devices' })).toHaveCount(0);

  // Every button is there; pressing one explains instead of changing anything.
  await page
    .getByRole('group', { name: 'Status' })
    .getByRole('button', { name: 'Awaiting payment' })
    .click();
  await page
    .getByRole('link', { name: /^#\d+$/ })
    .first()
    .click();
  await page.getByRole('button', { name: 'Mark paid' }).click();
  await expect(page.getByText(/look at everything, but not change it/)).toBeVisible();

  // The banner's link opens the demo shop; a purchase there needs no account.
  const shopTab = context.waitForEvent('page');
  await banner.getByRole('link', { name: /the demo shop/ }).click();
  const shop = await shopTab;
  await expect(shop.getByRole('heading', { level: 1, name: 'Demo Shop' })).toBeVisible();
  const mug = shop.getByRole('article', { name: 'Stoneware mug' });
  await mug.getByLabel('Option').selectOption({ label: 'Slate' });
  await mug.getByRole('button', { name: 'Add to cart: Stoneware mug' }).click();
  await shop.getByRole('link', { name: 'Cart 1 item' }).click();
  await expect(shop.getByRole('heading', { name: 'Your cart' })).toBeVisible();
  await shop.getByLabel('Name', { exact: true }).fill('Real Person');
  await shop.getByLabel('Email').fill('real.person@shop.example');
  await shop.getByRole('button', { name: 'Place order and pay' }).click();
  await shop.getByRole('button', { name: /^Pay / }).click();
  await expect(shop.getByText('Paid', { exact: true }).first()).toBeVisible();

  // Back in the dashboard, the order arrives (masked) on the next refresh.
  await page
    .getByRole('navigation', { name: 'Shop' })
    .getByRole('link', { name: 'Orders' })
    .click();
  await page.reload();
  await expect(page.getByRole('rowgroup', { name: 'Today', exact: true })).toContainText('R. P.');
  await expect(page.getByText('Real Person')).toHaveCount(0);

  // Leaving the demo goes back to the front page.
  await page.getByRole('button', { name: 'Leave the demo' }).click();
  await expect(page.getByRole('button', { name: 'Look around the demo' })).toBeVisible();
});

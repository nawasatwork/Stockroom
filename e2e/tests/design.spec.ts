// The look, checked by machine (M5 design note, "The visual design"): every main page of the
// dashboard, the demo and the public shop passes axe's WCAG 2.1 A and AA rules, and none
// scrolls sideways on a phone.
// A picture of each page at both widths is kept with the test's results, for a person to look at.
import AxeBuilder from '@axe-core/playwright';
import type { Page, TestInfo } from '@playwright/test';
import { expect, newPerson, signIn, signUp, test, verifyEmail } from '../support/test.ts';

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 860 };

/** axe's findings, as lines a person can act on: the rule, and where. */
async function accessibilityProblems(page: Page): Promise<string[]> {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  return results.violations.flatMap((violation) =>
    violation.nodes.map(
      (node) =>
        `${violation.id}: ${node.target.join(' ')}: ${(node.failureSummary ?? '').replace(/\s+/g, ' ')}`,
    ),
  );
}

/** How far the page is wider than the window (0 when nothing scrolls sideways). */
function sidewaysOverflow(page: Page): Promise<number> {
  return page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
}

async function checkPage(page: Page, testInfo: TestInfo, name: string, ready: () => Promise<void>) {
  await test.step(name, async () => {
    await page.setViewportSize(DESKTOP);
    await ready();
    // No pointer resting on a button: axe should judge the page as it looks at rest.
    await page.mouse.move(0, 0);
    expect(await accessibilityProblems(page), `axe on ${name}`).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath(`${name}-desktop.png`), fullPage: true });

    await page.setViewportSize(PHONE);
    await ready();
    expect(await sidewaysOverflow(page), `sideways scroll on ${name} at phone width`).toBe(0);
    await page.screenshot({ path: testInfo.outputPath(`${name}-phone.png`), fullPage: true });
  });
}

test('every main dashboard page is accessible and fits a phone', async ({ page }, testInfo) => {
  test.slow();
  // Colour fades off (index.css honours this), so axe never sees a button mid-change.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const owner = newPerson('Designer');

  // Signed out first: the front page and the sign-in form.
  await page.goto('/');
  await checkPage(page, testInfo, 'welcome', () =>
    expect(page.getByRole('link', { name: 'Create an account' })).toBeVisible(),
  );
  await page.goto('/sign-in');
  await checkPage(page, testInfo, 'sign-in', () =>
    expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible(),
  );

  await signUp(page, owner);
  await verifyEmail(page, owner);
  await signIn(page, owner);
  await checkPage(page, testInfo, 'organisations', () =>
    expect(page.getByRole('heading', { name: 'Your organisations' })).toBeVisible(),
  );

  // A shop with a long name (it must not push the menu off a phone), a product and an order.
  await page
    .getByLabel('Name')
    .fill(`The Very Long Named Kitchen and Table Goods Company ${owner.name}`);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page).toHaveURL(/\/products$/);
  await page.getByRole('link', { name: 'New product' }).click();
  await checkPage(page, testInfo, 'new-product', () =>
    expect(page.getByRole('button', { name: 'Create product' })).toBeVisible(),
  );
  await page.getByLabel('Name', { exact: true }).fill('Stoneware Mug');
  await page.getByLabel('Status').selectOption('active');
  await page.getByLabel('SKU').fill('MUG-1');
  await page.getByLabel('Price (USD)').fill('18');
  await page.getByLabel('Opening stock').fill('20');
  await page.getByRole('button', { name: 'Create product' }).click();
  await checkPage(page, testInfo, 'product', () =>
    expect(page.getByRole('heading', { name: 'Stoneware Mug' })).toBeVisible(),
  );

  await page.getByRole('link', { name: 'Orders' }).click();
  await checkPage(page, testInfo, 'orders-empty', () =>
    expect(page.getByText('No orders yet.')).toBeVisible(),
  );
  await page.getByRole('link', { name: 'New order' }).click();
  await page.getByLabel('Find products').fill('mug');
  await page.getByRole('button', { name: 'Add MUG-1' }).click();
  await page.getByLabel('Name', { exact: true }).fill('A Customer With Quite A Long Name Indeed');
  await checkPage(page, testInfo, 'new-order', () =>
    expect(page.getByRole('button', { name: 'Place order' })).toBeVisible(),
  );
  await page.getByRole('button', { name: 'Place order' }).click();
  await checkPage(page, testInfo, 'order', () =>
    expect(page.getByRole('heading', { name: 'Order #1001' })).toBeVisible(),
  );

  const sections: [string, () => Promise<void>][] = [
    ['products', () => expect(page.getByRole('row').filter({ hasText: 'MUG-1' })).toBeVisible()],
    [
      'orders',
      () => expect(page.getByRole('rowgroup', { name: 'Today', exact: true })).toBeVisible(),
    ],
    ['members', () => expect(page.getByRole('row').filter({ hasText: owner.email })).toBeVisible()],
    ['invites', () => expect(page.getByRole('heading', { name: 'Invite someone' })).toBeVisible()],
    [
      'webhooks',
      () => expect(page.getByRole('heading', { name: 'Add an endpoint' })).toBeVisible(),
    ],
    ['api-keys', () => expect(page.getByRole('heading', { name: 'New key' })).toBeVisible()],
    ['audit', () => expect(page.getByText('placed order #1001')).toBeVisible()],
    ['settings', () => expect(page.getByLabel('Shop name')).toBeVisible()],
  ];
  const base = page.url().replace(/\/orders\/[^/]+$/, '');
  for (const [section, ready] of sections) {
    await page.goto(`${base}/${section}`);
    await checkPage(page, testInfo, section, ready);
  }
  await page.goto(`${base}/products/import`);
  await checkPage(page, testInfo, 'import', () =>
    expect(page.getByRole('heading', { name: 'Import products' })).toBeVisible(),
  );

  await page.goto('/account/sessions');
  await checkPage(page, testInfo, 'sessions', () =>
    expect(page.getByRole('button', { name: /sign out/i }).first()).toBeVisible(),
  );
  await page.goto('/developers');
  await checkPage(page, testInfo, 'developers', () =>
    expect(page.getByRole('heading', { name: 'Stockroom API' })).toBeVisible(),
  );
  await page.goto('/status');
  await checkPage(page, testInfo, 'status', () =>
    expect(page.getByRole('heading', { level: 1 })).toBeVisible(),
  );
});

test('the demo and every shop page are accessible and fit a phone', async ({ page }, testInfo) => {
  test.slow();
  await page.emulateMedia({ reducedMotion: 'reduce' });

  // The demo's dashboard, with its banner.
  await page.goto('/');
  await page.getByRole('button', { name: 'Look around the demo' }).click();
  const banner = page.getByRole('region', { name: 'About the demo' });
  await checkPage(page, testInfo, 'demo-orders', () =>
    expect(page.getByRole('link', { name: /^#\d+$/ }).first()).toBeVisible(),
  );

  // The demo shop: a full page of products, some low, one sold out, one with options.
  const shopPath = await banner.getByRole('link', { name: /the demo shop/ }).getAttribute('href');
  await page.goto(shopPath ?? '/');
  const mug = page.getByRole('article', { name: 'Stoneware mug' });
  await checkPage(page, testInfo, 'shop', () => expect(mug).toBeVisible());
  await mug.getByRole('button', { name: 'Add to cart: Stoneware mug' }).click();
  await page
    .getByRole('article', { name: 'Cotton tea towels, set of 3' })
    .getByRole('button', { name: /to cart/ })
    .click();

  await page.getByRole('link', { name: 'Cart 2 items' }).click();
  await checkPage(page, testInfo, 'cart', () =>
    expect(page.getByRole('button', { name: 'Place order and pay' })).toBeVisible(),
  );
  await page.getByLabel('Name', { exact: true }).fill('A Customer With Quite A Long Name Indeed');
  await page.getByLabel('Email').fill('customer@shop.example');
  await page.getByRole('button', { name: 'Place order and pay' }).click();
  await checkPage(page, testInfo, 'payment', () =>
    expect(page.getByRole('heading', { name: 'Demo payment' })).toBeVisible(),
  );
  await page.getByRole('button', { name: /^Pay / }).click();
  await checkPage(page, testInfo, 'customer-order', () =>
    expect(page.getByRole('heading', { name: /^Order #\d+/ })).toBeVisible(),
  );

  await page.goto('/shop/no-such-shop');
  await checkPage(page, testInfo, 'shop-unavailable', () =>
    expect(page.getByText("This shop doesn't exist")).toBeVisible(),
  );
});

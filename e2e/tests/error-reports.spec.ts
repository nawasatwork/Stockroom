import { expect, newPerson, test } from '../support/test.ts';

test('an error in the browser is reported without the address or the person', async ({ page }) => {
  const reports: string[] = [];
  await page.route('https://sentry.example/**', async (route) => {
    reports.push(route.request().postData() ?? '');
    await route.fulfill({ json: {} });
  });
  const person = newPerson('Grace');
  await page.goto(`/shop/secret-shop/order?note=query-value-1#token=fragment-value-1`);
  await page.evaluate((email) => {
    document.cookie = 'visible=cookie-value-1';
    setTimeout(() => {
      throw new TypeError(`no mail to ${email}: "Grace Hopper"`);
    }, 0);
  }, person.email);

  await expect.poll(() => reports.length).toBe(1);
  const [report = ''] = reports;
  expect(report).toContain('no mail to [email]: [text]');
  expect(report).toContain('"route":"/shop/:slug/order"');
  const private_ = ['secret-shop', 'query-value-1', 'fragment-value-1', 'cookie-value-1'];
  for (const value of [...private_, person.email, 'Hopper', 'Mozilla']) {
    expect(report).not.toContain(value);
  }
});

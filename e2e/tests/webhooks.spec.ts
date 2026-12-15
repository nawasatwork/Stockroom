// A shop connects another system (here: a small server in this test), which then gets
// signed messages. The API runs with WEBHOOKS_ALLOW_PRIVATE, so it may call this machine.
import { createHmac } from 'node:crypto';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, newPerson, signIn, signUp, test, verifyEmail } from '../support/test.ts';

interface Message {
  headers: IncomingHttpHeaders;
  body: string;
}

test('an owner connects a webhook, gets signed events, and sends a failed one again', async ({
  page,
}) => {
  test.slow();
  const messages: Message[] = [];
  let status = 200;
  const receiver = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      messages.push({ headers: req.headers, body });
      res.writeHead(status).end(status === 200 ? 'thank you' : 'not today');
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${String((receiver.address() as AddressInfo).port)}/orders`;

  try {
    const owner = newPerson('Owner');
    await signUp(page, owner);
    await verifyEmail(page, owner);
    await signIn(page, owner);
    await page.getByLabel('Name').fill(`Hooks ${owner.name.split(' ')[1] ?? ''}`);
    await page.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(page).toHaveURL(/\/products$/);
    await page.getByRole('link', { name: 'New product' }).click();
    await page.getByLabel('Name', { exact: true }).fill('Coat Hook');
    await page.getByLabel('Status').selectOption('active');
    await page.getByLabel('SKU').fill('HOOK-1');
    await page.getByLabel('Price (USD)').fill('7.50');
    await page.getByLabel('Opening stock').fill('10');
    await page.getByRole('button', { name: 'Create product' }).click();
    await expect(page.getByRole('heading', { name: 'Coat Hook' })).toBeVisible();

    // Connect the receiver. A mistake is explained before anything is sent.
    await page.getByRole('link', { name: 'Webhooks' }).click();
    await page.getByLabel('Address').fill('my server');
    await page.getByRole('button', { name: 'Add endpoint' }).click();
    await expect(page.getByText('Enter a full address')).toBeVisible();
    await page.getByLabel('Address').fill(url);
    await page.getByRole('button', { name: 'Add endpoint' }).click();
    const secret = (await page.getByText(/^whsec_/).textContent()) ?? '';
    await page.getByRole('link', { name: url }).click();

    // The test event arrives, signed with the secret we were shown.
    await page.getByRole('button', { name: 'Send test event' }).click();
    const log = page.getByRole('region', { name: 'Deliveries' });
    const testEvent = log.getByRole('listitem').filter({ hasText: 'webhook.test' }).first();
    await expect(testEvent).toContainText('Delivered', { timeout: 15_000 });
    await expect(testEvent).toContainText('HTTP 200');
    expect(messages).toHaveLength(1);
    expect(isSigned(secret, messages[0])).toBe(true);

    // A test that fails stays in the list of failed ones until it is sent again.
    status = 500;
    await page.getByRole('button', { name: 'Send test event' }).click();
    await page.getByLabel('Show').selectOption('dead');
    const failed = log.getByRole('listitem').filter({ hasText: 'Failed' }).first();
    await expect(failed).toContainText('HTTP 500', { timeout: 35_000 });
    await failed.getByText('Details').click();
    await expect(failed.getByLabel('Answer')).toHaveText('not today');
    status = 200;
    await failed.getByRole('button', { name: 'Send again' }).click();
    await expect(log.getByText('No deliveries like this.')).toBeVisible({ timeout: 35_000 });
    expect(messages.at(-1)?.headers['webhook-id']).toBe(messages[1]?.headers['webhook-id']);

    // A real order tells the receiver by itself.
    await page.getByRole('link', { name: 'Orders' }).click();
    await page.getByRole('link', { name: 'New order' }).click();
    await page.getByLabel('Find products').fill('HOOK-1');
    await page.getByRole('button', { name: 'Add HOOK-1' }).click();
    await page.getByLabel('Name', { exact: true }).fill('Grace Customer');
    await page.getByRole('button', { name: 'Place order' }).click();
    await expect(page.getByRole('heading', { name: /Order #1001/ })).toBeVisible();
    await expect.poll(() => messages.at(-1)?.body, { timeout: 15_000 }).toContain('order.created');
    const event = JSON.parse(messages.at(-1)?.body ?? '{}') as {
      data: { order: { number: number; totalMinor: number } };
    };
    expect(event.data.order).toMatchObject({ number: 1001, totalMinor: 750 });
    expect(isSigned(secret, messages.at(-1))).toBe(true);
  } finally {
    receiver.close();
  }
});

/** As a receiver checks it (docs/WEBHOOKS.md). */
function isSigned(secret: string, message: Message | undefined): boolean {
  if (message === undefined) return false;
  const { headers, body } = message;
  const key = Buffer.from(secret.replace('whsec_', ''), 'base64');
  const content = `${String(headers['webhook-id'])}.${String(headers['webhook-timestamp'])}.${body}`;
  const expected = `v1,${createHmac('sha256', key).update(content).digest('base64')}`;
  return String(headers['webhook-signature']).split(' ').includes(expected);
}

import { expect, newPerson, signIn, signUp, test, verifyEmail } from '../support/test.ts';

// Real 1×1 images: the browser must be able to show them.
const RED_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==',
  'base64',
);
const BLUE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==',
  'base64',
);

test('an owner uploads, reorders and removes product images', async ({ page }) => {
  const owner = newPerson('Owner');
  await signUp(page, owner);
  await verifyEmail(page, owner);
  await signIn(page, owner);
  await page.getByLabel('Name').fill(`Images ${owner.name.split(' ')[1] ?? ''}`);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await page.getByRole('link', { name: 'New product' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Poster');
  await page.getByLabel('SKU').fill('POSTER');
  await page.getByLabel('Price (USD)').fill('9');
  await page.getByRole('button', { name: 'Create product' }).click();
  await expect(page.getByRole('heading', { name: 'Poster' })).toBeVisible();

  const images = page.getByRole('region', { name: 'Images' });
  const file = images.getByLabel('Add image');

  // Straight to storage (cross-origin PUT), then shown from a signed URL.
  await file.setInputFiles({ name: 'red.png', mimeType: 'image/png', buffer: RED_PNG });
  const first = images.getByRole('img', { name: 'Poster, image 1' });
  await expect(first).toBeVisible();
  await expect.poll(() => first.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
  const redUrl = await first.getAttribute('src');
  expect(redUrl).toContain('X-Amz-Signature=');

  // A web page renamed to .png is refused by the API after the upload.
  await file.setInputFiles({
    name: 'fake.png',
    mimeType: 'image/png',
    buffer: Buffer.from('<html><script>alert(1)</script></html>'),
  });
  await expect(images.getByText('The file is not a real PNG image.')).toBeVisible();
  // SVG is refused before anything is sent.
  await file.setInputFiles({
    name: 'logo.svg',
    mimeType: 'image/svg+xml',
    buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
  });
  await expect(images.getByText('Choose a JPEG, PNG or WebP image.')).toBeVisible();

  // A second image, moved to the front: it becomes the main one.
  await file.setInputFiles({ name: 'blue.png', mimeType: 'image/png', buffer: BLUE_PNG });
  await expect(images.getByRole('img')).toHaveCount(2);
  await images.getByRole('button', { name: 'Move image 2 earlier' }).click();
  await expect(images.getByRole('img', { name: 'Poster, image 2' })).toHaveAttribute(
    'src',
    redUrl ?? '',
  );

  // The list shows the main image.
  await page.getByRole('link', { name: '← Products' }).click();
  // Decorative (alt=""), so it has no "img" role: found as an element instead.
  const thumbnail = page.getByRole('row').filter({ hasText: 'Poster' }).locator('img');
  await expect.poll(() => thumbnail.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);

  // Remove one (the browser asks first).
  await page.getByRole('link', { name: 'Poster' }).click();
  page.once('dialog', (dialog) => void dialog.accept());
  await images.getByRole('button', { name: 'Remove image 1' }).click();
  await expect(images.getByRole('img')).toHaveCount(1);
  await expect(images.getByRole('img', { name: 'Poster, image 1' })).toHaveAttribute(
    'src',
    redUrl ?? '',
  );

  await page.getByRole('link', { name: 'Audit log' }).click();
  await expect(page.getByText('removed an image from Poster')).toBeVisible();
});

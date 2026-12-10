import { linkFromEmail } from '../support/mailpit.ts';
import { expect, newPerson, signIn, signUp, test, verifyEmail } from '../support/test.ts';

test('sign up, verify, sign in and sign out; the header keeps up', async ({ page }) => {
  const ada = newPerson('Ada');
  const header = page.getByRole('banner');

  await signUp(page, ada);
  await verifyEmail(page, ada);
  // The one-time token is cleared from the address bar once the page has read it.
  expect(page.url()).not.toContain('token=');

  await signIn(page, ada);
  await expect(page.getByRole('heading', { name: 'Your organisations' })).toBeVisible();
  // Regression (#21): the header used to keep "Sign in" until the page was reloaded.
  await expect(header.getByText(ada.name)).toBeVisible();
  await expect(header.getByRole('link', { name: 'Sign in' })).toHaveCount(0);

  await header.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/sign-in$/);
  await expect(header.getByRole('link', { name: 'Sign in' })).toBeVisible();
  await expect(header.getByText(ada.name)).toHaveCount(0);

  // Signed out for real: a signed-in page sends us to sign in, and back afterwards.
  await page.goto('/account/sessions');
  await expect(page).toHaveURL(/\/sign-in\?next=%2Faccount%2Fsessions$/);
  await signIn(page, ada);
  await expect(page).toHaveURL(/\/account\/sessions$/);
});

test('reset a forgotten password; the old one stops working', async ({ page }) => {
  const bea = newPerson('Bea');
  const newPassword = `${bea.password}-changed`;
  await signUp(page, bea);

  await page.goto('/forgot-password');
  await page.getByLabel('Email').fill(bea.email);
  await page.getByRole('button', { name: 'Send reset link' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();

  await page.goto(await linkFromEmail(bea.email, /^Reset your Stockroom password/));
  await page.getByLabel('New password').fill(newPassword);
  await page.getByLabel('Repeat it').fill(newPassword);
  await page.getByRole('button', { name: 'Change password' }).click();
  await expect(page.getByText('Password changed. Sign in with your new password.')).toBeVisible();

  await signIn(page, bea);
  await expect(page.getByRole('alert')).toContainText('Invalid email or password');

  await signIn(page, bea, newPassword);
  await expect(page.getByRole('heading', { name: 'Your organisations' })).toBeVisible();
});

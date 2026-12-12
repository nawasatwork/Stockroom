import { linkFromEmail } from '../support/mailpit.ts';
import { expect, newPerson, signIn, signUp, test, verifyEmail } from '../support/test.ts';

test('an owner invites a colleague, who signs up and joins', async ({ page, newVisitor }) => {
  const owner = newPerson('Owner');
  const colleague = newPerson('Colleague');
  const orgName = `Acme ${owner.name.split(' ')[1] ?? ''}`;

  // The owner creates an organisation.
  await signUp(page, owner);
  await verifyEmail(page, owner);
  await signIn(page, owner);
  await page.getByLabel('Name').fill(orgName);
  await page.getByLabel('Currency').selectOption('EUR');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page).toHaveURL(/\/orgs\/[a-f0-9]{24}\/products$/);
  await expect(page.getByRole('heading', { name: orgName })).toBeVisible();

  // ...and invites a colleague as staff.
  await page.getByRole('link', { name: 'Invites' }).click();
  await page.getByLabel('Email').fill(colleague.email);
  await page.getByRole('button', { name: 'Send invite' }).click();
  await expect(page.getByText(`Invite sent to ${colleague.email}.`)).toBeVisible();
  await expect(page.getByRole('listitem').filter({ hasText: colleague.email })).toContainText(
    'as staff',
  );

  // The colleague, in their own browser, opens the invite without an account yet.
  const them = await newVisitor();
  await them.goto(await linkFromEmail(colleague.email, /^You're invited/));
  await expect(them.getByRole('heading', { name: "You're invited" })).toBeVisible();
  await them.getByRole('main').getByRole('link', { name: 'Create account' }).click();
  // Pages load on demand: the address changes once the page has arrived. Wait for it, or
  // signUp() would open the page afresh and lose the invite's place.
  await expect(them).toHaveURL(/\/sign-up/);
  await signUp(them, colleague);
  await verifyEmail(them, colleague);
  // The invite was remembered through sign-up and verification.
  await them.getByRole('link', { name: 'Continue to your invitation' }).click();
  await them.getByRole('main').getByRole('link', { name: 'Sign in' }).click();
  await expect(them).toHaveURL(/\/sign-in/);
  await signIn(them, colleague);
  await expect(them.getByRole('heading', { name: 'Accept your invitation' })).toBeVisible();
  await them.getByRole('button', { name: 'Accept invitation' }).click();

  // They land in the organisation, as staff: no Invites or Audit log tabs.
  await expect(them.getByRole('heading', { name: orgName })).toBeVisible();
  await expect(them.getByRole('link', { name: 'Members' })).toBeVisible();
  await expect(them.getByRole('link', { name: 'Invites' })).toHaveCount(0);
  await expect(them.getByRole('link', { name: 'Settings' })).toHaveCount(0);
  // Staff see the products but can't add them.
  await expect(them.getByText('No products yet. An owner or admin can add them.')).toBeVisible();
  await expect(them.getByRole('link', { name: 'New product' })).toHaveCount(0);

  // The owner sees them in the members list and in the audit log.
  await page.getByRole('link', { name: 'Members' }).click();
  await expect(page.getByRole('row').filter({ hasText: colleague.email })).toBeVisible();
  await expect(page.getByLabel(`Role of ${colleague.name}`)).toHaveValue('staff');
  await page.getByRole('link', { name: 'Audit log' }).click();
  await expect(page.getByText('joined as staff')).toBeVisible();
  await expect(page.getByText(`invited ${colleague.email} as staff`)).toBeVisible();
});

test("someone outside an organisation can't open it", async ({ page, newVisitor }) => {
  const owner = newPerson('Owner');
  await signUp(page, owner);
  await verifyEmail(page, owner);
  await signIn(page, owner);
  await page.getByLabel('Name').fill(`Private ${owner.name.split(' ')[1] ?? ''}`);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page).toHaveURL(/\/orgs\/[a-f0-9]{24}\/products$/);
  const orgPath = new URL(page.url()).pathname;

  const stranger = newPerson('Stranger');
  const them = await newVisitor();
  await signUp(them, stranger);
  await signIn(them, stranger);
  await expect(them.getByRole('heading', { name: 'Your organisations' })).toBeVisible();
  await them.goto(orgPath);
  await expect(
    them.getByText("This organisation doesn't exist, or you're not a member of it."),
  ).toBeVisible();
  // Not a dead end: a way back to their own organisations.
  await them.getByRole('link', { name: 'Go to your organisations' }).click();
  await expect(them.getByRole('heading', { name: 'Your organisations' })).toBeVisible();
});

test('the owner changes the shop settings, and the audit log says so', async ({ page }) => {
  const owner = newPerson('Owner');
  await signUp(page, owner);
  await verifyEmail(page, owner);
  await signIn(page, owner);
  await page.getByLabel('Name').fill(`Settings ${owner.name.split(' ')[1] ?? ''}`);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page).toHaveURL(/\/products$/);

  await page.getByRole('link', { name: 'Settings' }).click();
  await expect(page.getByLabel('Currency')).toHaveValue('USD');
  await page.getByLabel('Shop name').fill('Renamed Shop');
  await page.getByLabel('Currency').selectOption('JPY');
  await page.getByLabel('Shop is open').check();
  await page.getByRole('button', { name: 'Save settings' }).click();
  await expect(page.getByText('Settings saved.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Renamed Shop' })).toBeVisible();

  // Saved on the server, not just on screen.
  await page.reload();
  await expect(page.getByLabel('Currency')).toHaveValue('JPY');
  await expect(page.getByLabel('Shop is open')).toBeChecked();

  await page.getByRole('link', { name: 'Audit log' }).click();
  await expect(
    page.getByText('changed the shop settings (name, currency, shop open)'),
  ).toBeVisible();
});

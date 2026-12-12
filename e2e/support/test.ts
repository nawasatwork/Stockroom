// The `test` every spec imports: Playwright's, plus a made-up client address per browser
// and the few steps (sign up, verify, sign in) that most journeys start with.
import { randomInt, randomUUID } from 'node:crypto';
import { test as base, expect, type BrowserContext, type Page } from '@playwright/test';
import { linkFromEmail } from './mailpit.ts';

/**
 * A random private address. The API rate-limits sign-ups and sign-ins per client IP, and
 * every test runs on one machine, so without this a few reruns would hit "too many
 * sign-ups". The API trusts X-Forwarded-For from the local dev proxy (TRUST_PROXY=loopback),
 * so each browser counts as a different visitor, like real users do.
 */
function randomIp(): string {
  return `10.${String(randomInt(256))}.${String(randomInt(256))}.${String(randomInt(1, 255))}`;
}

/**
 * Sends one made-up address on this browser's requests to our API, and only there. Sent
 * on every request (extraHTTPHeaders), the header also went to image storage, where a
 * cross-origin upload must first ask permission for each extra header; storage's CORS
 * rules rightly don't allow it, so uploads failed in tests but not for real users.
 */
async function giveAddress(context: BrowserContext, baseURL: string | undefined): Promise<void> {
  const ip = randomIp();
  const origin = baseURL === undefined ? undefined : new URL(baseURL).origin;
  await context.route(
    (url) => url.origin === origin && url.pathname.startsWith('/api/'),
    (route) => route.continue({ headers: { ...route.request().headers(), 'x-forwarded-for': ip } }),
  );
}

export interface Person {
  name: string;
  email: string;
  password: string;
}

/** A new person with a unique email address, so tests never see each other's data. */
export function newPerson(label: string): Person {
  const id = randomUUID().slice(0, 8);
  return {
    name: `${label} ${id}`,
    email: `e2e-${label.toLowerCase()}-${id}@shop.example`,
    password: `e2e-${id}-long-password`,
  };
}

export const test = base.extend<{ newVisitor: () => Promise<Page> }>({
  // The page every test gets is one visitor, at one address...
  context: async ({ context, baseURL }, use) => {
    await giveAddress(context, baseURL);
    await use(context);
  },

  // ...and newVisitor() opens a separate browser (own cookies and storage, own address)
  // for journeys with two people, such as an invite.
  newVisitor: async ({ browser, baseURL }, use) => {
    const contexts: BrowserContext[] = [];
    await use(async () => {
      const context = await browser.newContext(baseURL === undefined ? {} : { baseURL });
      await giveAddress(context, baseURL);
      contexts.push(context);
      return context.newPage();
    });
    await Promise.all(contexts.map((context) => context.close()));
  },
});

export { expect };

/**
 * Fills in the sign-up form on the current page (or opens it) and submits it. After
 * clicking a link to the form, wait for its URL first: pages load on demand, and the
 * address only changes once the page has arrived (the same goes for signIn).
 */
export async function signUp(page: Page, person: Person): Promise<void> {
  if (!page.url().includes('/sign-up')) await page.goto('/sign-up');
  await page.getByLabel('Name').fill(person.name);
  await page.getByLabel('Email').fill(person.email);
  await page.getByLabel('Password').fill(person.password);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
}

/** Opens the verification link from the email and confirms it. */
export async function verifyEmail(page: Page, person: Person): Promise<void> {
  await page.goto(await linkFromEmail(person.email, /^Verify your email/));
  await page.getByRole('button', { name: 'Verify my email' }).click();
  await expect(page.getByText('Your email address is verified.')).toBeVisible();
}

/** Signs in from the sign-in page; the caller checks where it lands. */
export async function signIn(page: Page, person: Person, password = person.password) {
  if (!page.url().includes('/sign-in')) await page.goto('/sign-in');
  await page.getByLabel('Email').fill(person.email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

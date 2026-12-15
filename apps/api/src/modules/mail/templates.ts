// The emails we send. Each has a plain-text and an HTML version.
//
// User-supplied text in them (names of people, shops and products) is HTML-escaped: someone
// could sign up as "<a href=...>" to plant a link in an email we send. Subjects never
// contain user input.
import { formatMoney } from '@stockroom/shared';
import type { OrderDocument } from '../orders/order.model.ts';
import type { MailMessage } from './mailer.ts';

interface Recipient {
  email: string;
  name: string;
}

export function verifyEmailMessage(to: Recipient, link: string): MailMessage {
  return message(to, 'Verify your email for Stockroom', [
    'Confirm that this is your email address by opening the link below.',
    { url: link, label: 'Verify email' },
    'The link works once and expires in 24 hours.',
    "If you didn't create a Stockroom account, ignore this email.",
  ]);
}

export function resetPasswordMessage(to: Recipient, link: string): MailMessage {
  return message(to, 'Reset your Stockroom password', [
    'Someone (hopefully you) asked to reset your password. Choose a new one here:',
    { url: link, label: 'Reset password' },
    'The link works once and expires in 30 minutes. Resetting signs you out on every device.',
    "If you didn't ask for this, ignore this email: your password stays as it is.",
  ]);
}

export function signUpAttemptMessage(to: Recipient, signInLink: string): MailMessage {
  return message(to, 'Someone tried to sign up with your email', [
    'Someone tried to create a Stockroom account with this email address, but you already have one. No new account was created.',
    'If that was you, sign in instead (or reset your password if you have forgotten it):',
    { url: signInLink, label: 'Sign in' },
    "If it wasn't you, you don't need to do anything.",
  ]);
}

export function passwordChangedMessage(to: Recipient, forgotLink: string): MailMessage {
  return message(to, 'Your Stockroom password was changed', [
    'Your password was just reset, and every device was signed out.',
    "If you didn't do this, reset your password again right away:",
    { url: forgotLink, label: 'Reset password' },
  ]);
}

export function inviteMessage(
  to: string,
  { orgName, inviterName }: { orgName: string; inviterName: string },
  link: string,
): MailMessage {
  return message({ email: to, name: '' }, "You're invited to an organisation on Stockroom", [
    `${inviterName} invited you to join ${orgName} on Stockroom.`,
    { url: link, label: 'Accept the invite' },
    `Sign in, or sign up, with this email address (${to}) to accept. The link works once and expires in 7 days.`,
    "If you weren't expecting this, ignore this email.",
  ]);
}

// Emails to a shop's customers. They don't greet by name: the name was typed into a public
// checkout, perhaps by someone else, and would be their words in our email.

export function orderReceivedMessage(
  to: string,
  shopName: string,
  order: OrderDocument,
  /** The private link; null if there is none (a staff order) or it can't be given. */
  link: string | null,
): MailMessage {
  const holdUntil = order.status === 'pending' ? order.holdUntil : null;
  return message({ email: to, name: '' }, `Order #${String(order.number)} received`, [
    `${shopName} has received your order #${String(order.number)}.`,
    orderLines(order),
    ...(holdUntil == null
      ? []
      : [`It isn't paid yet. The items are held for you until ${utcTime(holdUntil)}.`]),
    ...(link === null
      ? []
      : [
          { url: link, label: 'View your order' },
          'This link is private: anyone who has it can see your order.',
        ]),
    "If you didn't place this order, ignore this email: an order nobody pays for is cancelled.",
  ]);
}

export function orderPaidMessage(to: string, shopName: string, order: OrderDocument): MailMessage {
  return message({ email: to, name: '' }, `Order #${String(order.number)} paid`, [
    `${shopName} has received your payment for order #${String(order.number)}. Thank you!`,
    orderLines(order),
  ]);
}

export function orderRefundedMessage(
  to: string,
  shopName: string,
  order: OrderDocument,
): MailMessage {
  const amount = formatMoney(order.totalMinor, order.currency, 'en');
  return message({ email: to, name: '' }, `Order #${String(order.number)} refunded`, [
    `${shopName} has refunded ${amount} for your order #${String(order.number)}.`,
    ...(order.payment == null
      ? []
      : ['It goes back to the way you paid, which can take a few working days.']),
  ]);
}

export function orderCancelledMessage(
  to: string,
  shopName: string,
  order: OrderDocument,
): MailMessage {
  return message({ email: to, name: '' }, `Order #${String(order.number)} cancelled`, [
    `Your order #${String(order.number)} from ${shopName} was cancelled. Its items are no longer held for you.`,
    // A payment that arrives after all is returned (ADR 0021).
    ...(order.payment == null
      ? []
      : ['If a payment for it still goes through, it is refunded in full.']),
  ]);
}

function orderLines(order: OrderDocument): string {
  const money = (minor: number) => formatMoney(minor, order.currency, 'en');
  return [
    ...order.lines.map((line) => {
      const name = line.title === '' ? line.name : `${line.name} (${line.title})`;
      return `${String(line.quantity)} × ${name}: ${money(line.lineTotalMinor)}`;
    }),
    `Total: ${money(order.totalMinor)}`,
  ].join('\n');
}

/** We don't know the customer's time zone, so the zone is always named. */
function utcTime(at: Date): string {
  const time = new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'UTC',
  });
  return `${time.format(at)} UTC`;
}

/** A paragraph (its line breaks are kept) or a link. */
type Block = string | { url: string; label: string };

function message(to: Recipient, subject: string, blocks: Block[]): MailMessage {
  const greeting = to.name === '' ? 'Hi,' : `Hi ${to.name},`;
  const text = [greeting, ...blocks.map((b) => (typeof b === 'string' ? b : b.url))].join('\n\n');
  const html = [
    `<p>${escapeHtml(greeting)}</p>`,
    ...blocks.map((b) =>
      typeof b === 'string'
        ? `<p>${escapeHtml(b).replaceAll('\n', '<br>')}</p>`
        : `<p><a href="${escapeHtml(b.url)}">${escapeHtml(b.label)}</a></p>`,
    ),
  ].join('\n');
  return { to: to.email, subject, text, html };
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

// The account emails. Each has a plain-text and an HTML version.
//
// The user's name is the only user-supplied text in them, and it is HTML-escaped: someone
// could sign up as "<a href=...>" to plant a link in an email we send. Subjects never
// contain user input.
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

type Block = string | { url: string; label: string };

function message(to: Recipient, subject: string, blocks: Block[]): MailMessage {
  const greeting = to.name === '' ? 'Hi,' : `Hi ${to.name},`;
  const text = [greeting, ...blocks.map((b) => (typeof b === 'string' ? b : b.url))].join('\n\n');
  const html = [
    `<p>${escapeHtml(greeting)}</p>`,
    ...blocks.map((b) =>
      typeof b === 'string'
        ? `<p>${escapeHtml(b)}</p>`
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

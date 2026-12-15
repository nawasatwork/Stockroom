// Reads the emails the API sent, from Mailpit's HTTP API (docs: Mailpit's /api/v1/swagger.json).
import { expect } from '@playwright/test';

const MAILPIT_URL = process.env.MAILPIT_URL ?? 'http://localhost:8025';

interface MessageSummary {
  ID: string;
  Subject: string;
}

/**
 * The link in the newest email to `to` whose subject matches, waiting for it to arrive.
 * The API sends emails after it has answered (ADR 0014), so they show up a moment later.
 */
export async function linkFromEmail(to: string, subject: RegExp): Promise<string> {
  let link: string | undefined;
  await expect
    .poll(
      async () => {
        link = await findLink(to, subject);
        return link;
      },
      { message: `an email to ${to} with subject ${String(subject)}`, timeout: 15_000 },
    )
    .toBeDefined();
  if (link === undefined) throw new Error('unreachable: poll passed without a link');
  return link;
}

/** Waits for an email to `to` whose subject matches. */
export async function expectEmail(to: string, subject: RegExp): Promise<void> {
  await expect
    .poll(() => findMessage(to, subject), {
      message: `an email to ${to} with subject ${String(subject)}`,
      timeout: 15_000,
    })
    .toBeDefined();
}

async function findMessage(to: string, subject: RegExp): Promise<MessageSummary | undefined> {
  const search = new URL('/api/v1/search', MAILPIT_URL);
  search.searchParams.set('query', `to:"${to}"`);
  // Newest first.
  const { messages } = await getJson<{ messages: MessageSummary[] }>(search);
  return messages.find((message) => subject.test(message.Subject));
}

async function findLink(to: string, subject: RegExp): Promise<string | undefined> {
  const match = await findMessage(to, subject);
  if (match === undefined) return undefined;

  const { Text } = await getJson<{ Text: string }>(
    new URL(`/api/v1/message/${match.ID}`, MAILPIT_URL),
  );
  return /https?:\/\/\S+#token=[\w-]+/.exec(Text)?.[0];
}

async function getJson<T>(url: URL): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Mailpit answered ${String(res.status)} for ${url.pathname}`);
  return (await res.json()) as T;
}

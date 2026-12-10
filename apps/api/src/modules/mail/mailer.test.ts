import { describe, expect, it, vi } from 'vitest';
import { createMailer, MailError, mailerConfigFromEnv, parseAddress } from './mailer.ts';
import { escapeHtml, verifyEmailMessage } from './templates.ts';

const message = { to: 'alice@shop.example', subject: 'Hi', text: 'plain', html: '<p>html</p>' };

/** A fetch that records its call and answers with `response`. */
function fakeFetch(response: Response) {
  return vi.fn<typeof fetch>(() => Promise.resolve(response));
}

function sentRequest(fetchMock: ReturnType<typeof fakeFetch>) {
  const [url, init] = fetchMock.mock.calls[0] ?? [];
  return {
    url: url as string,
    headers: (init?.headers ?? {}) as Record<string, string>,
    body: JSON.parse(init?.body as string) as unknown,
  };
}

describe('Mailpit mailer', () => {
  it('posts the message to /api/v1/send in Mailpit’s shape', async () => {
    const fetchMock = fakeFetch(Response.json({ ID: 'abc' }));
    const mailer = createMailer(
      { transport: 'mailpit', from: 'Stockroom <no-reply@x.test>', mailpitUrl: 'http://mp:8025' },
      fetchMock,
    );
    await mailer.send(message);

    const sent = sentRequest(fetchMock);
    expect(sent.url).toBe('http://mp:8025/api/v1/send');
    expect(sent.body).toEqual({
      From: { Email: 'no-reply@x.test', Name: 'Stockroom' },
      To: [{ Email: 'alice@shop.example' }],
      Subject: 'Hi',
      Text: 'plain',
      HTML: '<p>html</p>',
    });
  });

  it('throws MailError when Mailpit refuses', async () => {
    const mailer = createMailer(
      { transport: 'mailpit', from: 'a@x.test', mailpitUrl: 'http://mp:8025' },
      fakeFetch(new Response('bad', { status: 400 })),
    );
    await expect(mailer.send(message)).rejects.toMatchObject({ name: 'MailError', status: 400 });
  });
});

describe('Resend mailer', () => {
  const config = {
    transport: 'resend',
    from: 'Stockroom <onboarding@resend.dev>',
    resendApiKey: 're_secret_key',
  } as const;

  it('posts to Resend with the API key, a User-Agent and the message', async () => {
    const fetchMock = fakeFetch(Response.json({ id: '49a3999c' }));
    await createMailer(config, fetchMock).send(message);

    const sent = sentRequest(fetchMock);
    expect(sent.url).toBe('https://api.resend.com/emails');
    expect(sent.headers).toMatchObject({
      Authorization: 'Bearer re_secret_key',
      'Content-Type': 'application/json',
      'User-Agent': 'stockroom-api',
    });
    expect(sent.body).toEqual({
      from: 'Stockroom <onboarding@resend.dev>',
      to: ['alice@shop.example'],
      subject: 'Hi',
      text: 'plain',
      html: '<p>html</p>',
    });
  });

  it('keeps only the error type from a refusal, not its message or the key', async () => {
    const refusal = Response.json(
      {
        name: 'validation_error',
        message: 'You can only send testing emails to your own email address (owner@x.test).',
      },
      { status: 403 },
    );
    const error = await createMailer(config, fakeFetch(refusal))
      .send(message)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MailError);
    expect(error).toMatchObject({ status: 403 });
    expect((error as Error).message).toBe('Resend refused the message (validation_error)');
    expect(JSON.stringify(error)).not.toMatch(/owner@x\.test|re_secret_key/);
  });

  it('turns a network failure into MailError', async () => {
    const fetchMock = vi.fn<typeof fetch>(() => Promise.reject(new TypeError('fetch failed')));
    await expect(createMailer(config, fetchMock).send(message)).rejects.toMatchObject({
      name: 'MailError',
      message: 'Mail provider unreachable',
    });
  });
});

describe('mailerConfigFromEnv', () => {
  it('picks the transport and its settings', () => {
    const base = { MAIL_FROM: 'a@x.test', MAILPIT_URL: 'http://localhost:8025' };
    expect(
      mailerConfigFromEnv({ ...base, MAIL_TRANSPORT: 'mailpit', RESEND_API_KEY: undefined }),
    ).toEqual({ transport: 'mailpit', from: 'a@x.test', mailpitUrl: 'http://localhost:8025' });
    expect(
      mailerConfigFromEnv({ ...base, MAIL_TRANSPORT: 'resend', RESEND_API_KEY: 're_k' }),
    ).toEqual({ transport: 'resend', from: 'a@x.test', resendApiKey: 're_k' });
  });
});

describe('parseAddress', () => {
  it.each([
    ['Stockroom <a@x.test>', { name: 'Stockroom', email: 'a@x.test' }],
    ['a@x.test', { name: '', email: 'a@x.test' }],
    ['  The Shop  <a@x.test> ', { name: 'The Shop', email: 'a@x.test' }],
  ])('parses %s', (input, expected) => {
    expect(parseAddress(input)).toEqual(expected);
  });
});

describe('templates', () => {
  it('escapes the user’s name in HTML but not in plain text', () => {
    const name = '<a href="https://evil.example">Click</a>';
    const mail = verifyEmailMessage({ email: 'a@x.test', name }, 'https://app/verify#token=t');
    expect(mail.html).not.toContain('<a href="https://evil.example">');
    expect(mail.html).toContain(escapeHtml(name));
    expect(mail.text).toContain(name);
    expect(mail.subject).not.toContain(name);
  });
});

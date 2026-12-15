// The call to an address we don't trust, against real servers on this machine.
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Resolver } from '../../lib/public-address.ts';
import { createWebhookSender, MAX_RESPONSE_BYTES } from './sender.ts';

const servers: Server[] = [];

async function serve(listener: RequestListener): Promise<string> {
  const server = createServer(listener);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

const local = createWebhookSender({ allowPrivate: true, timeoutMs: 400 });
const named =
  (...answers: string[]): Resolver =>
  () =>
    Promise.resolve([{ address: answers.shift() ?? '127.0.0.1', family: 4 }]);

describe('sending', () => {
  it('posts the exact body with its headers, and reads the answer', async () => {
    const seen: unknown[] = [];
    const url = await serve((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => (body += chunk.toString()));
      req.on('end', () => {
        seen.push([req.method, req.url, body, req.headers['webhook-id']]);
        expect(req.headers).toMatchObject({
          'content-type': 'application/json',
          'user-agent': 'Stockroom-Webhooks/1',
        });
        res.writeHead(202).end('thanks');
      });
    });
    const result = await local.send(`${url}/hook?key=1`, '{"a":"ü"}', { 'webhook-id': 'msg_1' });
    expect(result).toMatchObject({ statusCode: 202, error: null, response: 'thanks' });
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(seen).toEqual([['POST', '/hook?key=1', '{"a":"ü"}', 'msg_1']]);
  });

  it('does not follow a redirect', async () => {
    const target = vi.fn<RequestListener>((_req, res) => res.end());
    const elsewhere = await serve(target);
    const url = await serve((_req, res) => res.writeHead(307, { location: elsewhere }).end());
    expect(await local.send(url, '{}', {})).toMatchObject({ statusCode: 307 });
    expect(target).not.toHaveBeenCalled();
  });

  it('keeps only the start of a long answer, and hangs up', async () => {
    let hungUp = false;
    const url = await serve((_req, res) => {
      res.on('close', () => (hungUp = !res.writableFinished));
      const more = () => {
        while (!res.destroyed && res.write('x'.repeat(10_000)));
      };
      res.on('drain', more);
      more();
    });
    const result = await local.send(url, '{}', {});
    expect(result.statusCode).toBe(200);
    expect(result.response).toBe('x'.repeat(MAX_RESPONSE_BYTES));
    await vi.waitFor(() => {
      expect(hungUp).toBe(true);
    });
  });

  it('gives up on a silent server, but counts an answer whose body never ends', async () => {
    const silent = await serve(() => undefined);
    expect(await local.send(silent, '{}', {})).toMatchObject({
      statusCode: null,
      error: 'No answer within 0.4 seconds',
    });
    const dripping = await serve((_req, res) => res.writeHead(200).write('ok'));
    expect(await local.send(dripping, '{}', {})).toMatchObject({
      statusCode: 200,
      error: null,
      response: 'ok',
    });
  });

  it('says what went wrong when nobody is there', async () => {
    const closed = await serve(() => undefined);
    const server = servers.pop();
    await new Promise((resolve) => server?.close(resolve));
    expect(await local.send(closed, '{}', {})).toMatchObject({
      statusCode: null,
      error: 'The connection was refused',
    });
    const broken = await serve((req) => req.socket.destroy());
    expect(await local.send(broken, '{}', {})).toMatchObject({
      error: 'The connection was closed before an answer came',
    });
  });
});

describe('addresses we refuse', () => {
  const strict = (resolve?: Resolver) =>
    createWebhookSender({ timeoutMs: 400, ...(resolve === undefined ? {} : { resolve }) });

  it.each([
    ['http://example.com/', 'The address must start with https://'],
    ['https://example.com:8443/', 'Only the standard port (443) is allowed'],
    ['https://user:pass@example.com/', 'The address can’t contain a username or password'],
    ['https://127.0.0.1/', 'This address is not on the public internet'],
    ['https://2130706433/', 'This address is not on the public internet'], // 127.0.0.1
    ['https://0x7f.1/', 'This address is not on the public internet'], // and again
    ['https://[::1]/', 'This address is not on the public internet'],
    ['https://[::ffff:169.254.169.254]/', 'This address is not on the public internet'],
    ['https://inside.example/', 'This address is not on the public internet'],
  ])('%s', async (url, problem) => {
    const sender = strict(named('10.0.0.5', '10.0.0.5'));
    expect(await sender.problemWith(url)).toBe(problem);
    // And not only when the endpoint is created: the call itself refuses too.
    const result = await sender.send(url, '{}', {});
    expect(result.statusCode).toBeNull();
    expect(result.error).not.toBeNull();
  });

  it('accepts a public one, and names an unknown host', async () => {
    expect(await strict(named('93.184.215.14')).problemWith('https://good.example/x')).toBeNull();
    const unknown = strict(() =>
      Promise.reject(Object.assign(new Error('no'), { code: 'ENOTFOUND' })),
    );
    expect(await unknown.problemWith('https://nope.example/')).toBe(
      'This host name can’t be found',
    );
  });

  it('checks the address the socket connects to, not only the one looked up before', async () => {
    // Public when we look, private a moment later (DNS rebinding).
    const resolve = vi.fn(named('93.184.215.14', '127.0.0.1'));
    const result = await strict(resolve).send('https://rebind.example/', '{}', {});
    expect(result).toMatchObject({
      statusCode: null,
      error: 'The address is not on the public internet',
    });
    expect(resolve).toHaveBeenCalledTimes(2);
  });
});

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createShutdown, type Closer, type ShutdownOptions } from '../src/lib/shutdown.ts';
import { captureLogger } from './helpers/capture-logger.ts';

const servers: Server[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

/** A server whose responses take `delayMs`, to simulate an in-flight request. */
async function startServer(delayMs = 0): Promise<{ server: Server; url: string }> {
  const server = createServer((_req, res) => {
    setTimeout(() => res.end('done'), delayMs);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}` };
}

function options(server: Server, overrides: Partial<ShutdownOptions> = {}): ShutdownOptions {
  return {
    server,
    logger: captureLogger().logger,
    closers: [],
    timeoutMs: 5000,
    exit: vi.fn(),
    ...overrides,
  };
}

describe('createShutdown', () => {
  it('finishes in-flight requests, then closes resources in order, then exits 0', async () => {
    const { server, url } = await startServer(200);
    const order: string[] = [];
    const closer = (name: string): Closer => ({
      name,
      close: () => {
        order.push(name);
        return Promise.resolve();
      },
    });
    const exit = vi.fn();
    const { shutdown } = createShutdown(
      options(server, { closers: [closer('mongo'), closer('redis')], exit }),
    );

    const inFlight = fetch(`${url}/slow`); // starts before shutdown
    await new Promise((resolve) => setTimeout(resolve, 50));
    const done = shutdown('SIGTERM');

    const res = await inFlight;
    expect(await res.text()).toBe('done'); // not dropped
    await done;
    expect(order).toEqual(['mongo', 'redis']);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('ends live streams, which would otherwise hold it up for minutes', async () => {
    const { server, url } = await startServer(60_000);
    const exit = vi.fn();
    const endStreams = vi.fn(() => {
      server.closeAllConnections();
    });
    const { shutdown } = createShutdown(options(server, { endStreams, exit }));
    const open = fetch(url).catch(() => 'ended');
    await new Promise((resolve) => setTimeout(resolve, 50));
    await shutdown('SIGTERM');
    expect(endStreams).toHaveBeenCalledOnce();
    expect(await open).toBe('ended');
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('reports not ready as soon as shutdown starts', async () => {
    const { server } = await startServer();
    const { shutdown, readinessCheck } = createShutdown(options(server));
    await expect(readinessCheck.check()).resolves.toBeUndefined();
    const done = shutdown('SIGTERM');
    await expect(readinessCheck.check()).rejects.toThrow('Shutting down');
    await done;
  });

  it('forces exit 1 if a resource never closes', async () => {
    const { server } = await startServer();
    const exit = vi.fn();
    const stuck: Closer = { name: 'stuck', close: () => new Promise(() => undefined) };
    const { shutdown } = createShutdown(
      options(server, { closers: [stuck], timeoutMs: 100, exit }),
    );
    void shutdown('SIGTERM');
    await vi.waitFor(() => {
      expect(exit).toHaveBeenCalledWith(1);
    });
  });

  it('ignores a second signal while already shutting down', async () => {
    const { server } = await startServer();
    const exit = vi.fn();
    const { shutdown } = createShutdown(options(server, { exit }));
    await Promise.all([shutdown('SIGTERM'), shutdown('SIGINT')]);
    expect(exit).toHaveBeenCalledTimes(1);
  });
});

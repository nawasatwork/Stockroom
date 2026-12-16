// Graceful shutdown for the long-running entry (src/server.ts), used locally and on any
// host that runs a process. (Production runs as a Vercel Function, where the platform
// drains instances itself; ADR 0008.) When such a host stops the API, it sends SIGTERM,
// and we should not drop requests that are halfway through:
//
//   1. mark the instance not ready (GET /api/ready → 503), so no new traffic is routed here
//   2. end live streams, stop accepting new connections, and wait for in-flight requests to finish
//   3. close MongoDB and Redis cleanly
//   4. exit 0
//
// If any step hangs, a timer forces exit 1 so the process can never hang forever.
import type { Server } from 'node:http';
import type { Logger } from 'pino';
import type { ReadinessCheck } from '../modules/health/health.routes.ts';

export interface Closer {
  name: string;
  close: () => Promise<unknown>;
}

export interface ShutdownOptions {
  server: Server;
  logger: Logger;
  /** Ends responses that would otherwise stay open for minutes (live updates). */
  endStreams?: () => void;
  /** Closed in order, after the HTTP server has stopped. */
  closers: readonly Closer[];
  timeoutMs: number;
  /** process.exit in production; a spy in tests. */
  exit: (code: number) => void;
}

export interface Shutdown {
  /** Starts shutting down. Calling it again while it runs does nothing. */
  shutdown: (reason: string) => Promise<void>;
  /** Fails while shutting down, so the load balancer stops sending traffic here. */
  readinessCheck: ReadinessCheck;
}

export function createShutdown(options: ShutdownOptions): Shutdown {
  const { server, logger, endStreams, closers, timeoutMs, exit } = options;
  let shuttingDown = false;

  async function shutdown(reason: string): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ reason }, 'Shutting down');

    const forceExit = setTimeout(() => {
      logger.error({ timeoutMs }, 'Shutdown timed out; forcing exit');
      exit(1);
    }, timeoutMs);
    // Don't let this timer alone keep the process alive.
    forceExit.unref();

    try {
      endStreams?.();
      // close(): stop accepting connections; the callback runs once in-flight requests
      // have finished. Idle keep-alive connections are closed by Node itself.
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
      for (const closer of closers) {
        await closer.close();
        logger.info({ resource: closer.name }, 'Closed');
      }
      clearTimeout(forceExit);
      logger.info('Shutdown complete');
      exit(0);
    } catch (error) {
      clearTimeout(forceExit);
      logger.error({ err: error }, 'Error during shutdown');
      exit(1);
    }
  }

  return {
    shutdown,
    readinessCheck: {
      name: 'lifecycle',
      check: () => (shuttingDown ? Promise.reject(new Error('Shutting down')) : Promise.resolve()),
    },
  };
}

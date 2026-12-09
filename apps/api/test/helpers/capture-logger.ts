import type { Logger } from 'pino';
import { createLogger } from '../../src/lib/logger.ts';

export type LogLine = Record<string, unknown> & { level: number; msg?: string };

/** A real logger (same options as production) whose JSON output is kept in `lines`. */
export function captureLogger(): { logger: Logger; lines: LogLine[] } {
  const lines: LogLine[] = [];
  const destination = {
    write(chunk: string) {
      lines.push(JSON.parse(chunk) as LogLine);
    },
  };
  return { logger: createLogger({ level: 'trace', pretty: false }, destination), lines };
}

import { pino, type DestinationStream, type Logger, type LoggerOptions } from 'pino';

/**
 * Paths in log objects that are replaced with "[REDACTED]" before anything is written.
 * Secrets must never reach logs: logs are copied to log services, shared in bug reports
 * and kept far longer than a session lasts.
 */
export const REDACTED_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'res.headers["set-cookie"]',
];

export interface LoggerConfig {
  level: string;
  /** Human-readable coloured output for local development; JSON otherwise. */
  pretty: boolean;
  /** Also told about every line at error level or above (error-reports.ts). */
  onErrorLogged?: ((details: unknown, bindings: Record<string, unknown>) => void) | undefined;
}

const ERROR_LEVEL = 50;

/**
 * Creates the root logger. Production writes one JSON object per line to stdout, which
 * hosting platforms collect. `destination` lets tests capture output.
 */
export function createLogger(config: LoggerConfig, destination?: DestinationStream): Logger {
  const options: LoggerOptions = {
    level: config.level,
    redact: { paths: REDACTED_PATHS, censor: '[REDACTED]' },
    timestamp: pino.stdTimeFunctions.isoTime,
  };
  const { onErrorLogged } = config;
  if (onErrorLogged !== undefined) {
    options.hooks = {
      logMethod(args, method, level) {
        // Loggers made from this one (one per request, one per job) come through here too;
        // their bindings hold the request's or the job's id.
        if (level >= ERROR_LEVEL) onErrorLogged(args[0], this.bindings());
        method.apply(this, args);
      },
    };
  }

  if (config.pretty) {
    // pino-pretty is a dev dependency, loaded only in development.
    return pino({
      ...options,
      transport: {
        target: 'pino-pretty',
        options: { translateTime: 'SYS:HH:MM:ss.l', ignore: 'pid,hostname' },
      },
    });
  }
  return destination ? pino(options, destination) : pino(options);
}

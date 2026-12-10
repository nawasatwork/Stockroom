import { ErrorCode, type FieldError } from '@stockroom/shared';

export interface AppErrorOptions {
  /** Human-readable explanation of this occurrence. Shown to the client. */
  detail?: string | undefined;
  /** Field-level problems, for validation errors. */
  errors?: readonly FieldError[] | undefined;
  /** The underlying error, kept for logs only; never sent to the client. */
  cause?: unknown;
  /** For 429 and 503: sent as the Retry-After header (seconds). */
  retryAfterSeconds?: number | undefined;
}

/**
 * An expected error that we throw on purpose ("this product does not exist").
 * The error handler turns it into a Problem Details response with exactly this status,
 * code and detail. Anything that is NOT an AppError is treated as a bug and becomes a
 * generic 500, so internal messages never leak to clients by accident.
 */
export class AppError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly title: string;
  readonly detail: string | undefined;
  readonly errors: readonly FieldError[] | undefined;
  readonly retryAfterSeconds: number | undefined;

  constructor(status: number, code: ErrorCode, title: string, options: AppErrorOptions = {}) {
    super(options.detail ?? title, { cause: options.cause });
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.title = title;
    this.detail = options.detail;
    this.errors = options.errors;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

export function notFoundError(detail?: string): AppError {
  return new AppError(404, ErrorCode.NOT_FOUND, 'Not found', { detail });
}

export function serviceUnavailableError(detail?: string): AppError {
  return new AppError(503, ErrorCode.SERVICE_UNAVAILABLE, 'Service unavailable', { detail });
}

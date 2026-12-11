import type { ErrorCode, ProblemDetails } from '@stockroom/shared';

/** Thrown for any non-2xx response. `problem` is set when the body was Problem Details. */
export class ApiError extends Error {
  readonly status: number;
  readonly problem: ProblemDetails | undefined;

  constructor(status: number, problem: ProblemDetails | undefined) {
    super(problem?.detail ?? problem?.title ?? `Request failed with status ${String(status)}`);
    this.name = 'ApiError';
    this.status = status;
    this.problem = problem;
  }

  get code(): ErrorCode | undefined {
    return this.problem?.code;
  }
}

/** An error whose message is written for the user (e.g. an upload storage refused). */
export class UserFacingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserFacingError';
  }
}

/** A message for the user, for any error a request can produce. */
export function errorMessage(error: unknown): string {
  if (error instanceof UserFacingError) return error.message;
  if (error instanceof ApiError) {
    if (error.problem) return error.problem.detail ?? error.problem.title;
    return 'The server could not be reached. Try again in a moment.';
  }
  return 'Something went wrong. Try again.';
}

/** Field-level validation errors from a 400 VALIDATION_FAILED, keyed by field name. */
export function fieldErrors(error: unknown): Record<string, string> {
  if (!(error instanceof ApiError) || !error.problem?.errors) return {};
  return Object.fromEntries(error.problem.errors.map((e) => [e.path, e.message]));
}

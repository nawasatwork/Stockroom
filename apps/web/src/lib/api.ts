// The one way the dashboard talks to the API.
//
// - Paths are relative ("/api/..."): the browser only ever talks to its own origin, and
//   the Vite proxy (dev) or Vercel rewrite (prod) forwards to the API (ADR 0005).
// - Every response is validated with a zod schema from @stockroom/shared, so a mismatch
//   between API and dashboard fails loudly here instead of as `undefined` in the UI.
// - Error responses are parsed as RFC 9457 Problem Details (ADR 0004).
import { problemDetailsSchema, type ProblemDetails } from '@stockroom/shared';
import type { z } from 'zod';

/** Thrown for any non-2xx response. `problem` is set when the body was Problem Details. */
export class ApiError extends Error {
  readonly status: number;
  readonly problem: ProblemDetails | undefined;

  constructor(status: number, problem: ProblemDetails | undefined) {
    super(problem?.detail ?? problem?.title ?? `Request failed with status ${status}`);
    this.name = 'ApiError';
    this.status = status;
    this.problem = problem;
  }
}

export async function apiGet<T>(path: string, schema: z.ZodType<T>): Promise<T> {
  const response = await fetch(path, { headers: { Accept: 'application/json' } });
  const body: unknown = await response.json().catch(() => undefined);

  if (!response.ok) {
    const parsed = problemDetailsSchema.safeParse(body);
    throw new ApiError(response.status, parsed.success ? parsed.data : undefined);
  }
  return schema.parse(body);
}

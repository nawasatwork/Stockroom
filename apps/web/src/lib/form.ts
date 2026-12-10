// Forms are plain <form> elements read with FormData, and validated with the same zod
// schemas the API uses (@stockroom/shared), so the user sees mistakes before a request
// is sent. The API checks again: the browser's check is for convenience, not security.
import type { z } from 'zod';

export type FormResult<T> = { ok: true; data: T } | { ok: false; errors: Record<string, string> };

export function readForm<T>(schema: z.ZodType<T>, form: HTMLFormElement): FormResult<T> {
  const values = Object.fromEntries(new FormData(form));
  const parsed = schema.safeParse(values);
  if (parsed.success) return { ok: true, data: parsed.data };
  const errors: Record<string, string> = {};
  for (const issue of parsed.error.issues) {
    const path = issue.path.join('.');
    errors[path] ??= issue.message;
  }
  return { ok: false, errors };
}

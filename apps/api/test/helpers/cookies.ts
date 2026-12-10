import type { Response } from 'supertest';

/** Set-Cookie headers of a response, by cookie name. */
export function setCookies(res: Response): Record<string, string> {
  const raw = res.headers['set-cookie'] as unknown;
  const list = Array.isArray(raw) ? (raw as string[]) : [];
  return Object.fromEntries(list.map((c) => [c.slice(0, c.indexOf('=')), c]));
}

/** The value a response set for one cookie, or undefined. */
export function cookieValue(res: Response, name: string): string | undefined {
  const cookie = setCookies(res)[name];
  if (cookie === undefined) return undefined;
  return cookie.slice(name.length + 1, cookie.indexOf(';'));
}

/** A Cookie request header built from name/value pairs (undefined values skipped). */
export function cookieHeader(cookies: Record<string, string | undefined>): string {
  return Object.entries(cookies)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([name, value]) => `${name}=${value}`)
    .join('; ');
}

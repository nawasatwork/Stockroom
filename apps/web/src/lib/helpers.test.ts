import { loginRequestSchema } from '@stockroom/shared';
import { describe, expect, it } from 'vitest';
import { describeDevice } from '../pages/sessions-page.tsx';
import { safeNext } from './auth.ts';
import { readForm } from './form.ts';
import { tokenFromHash } from './link-token.ts';

describe('safeNext (no open redirects)', () => {
  it.each([
    ['/orgs/123/members', '/orgs/123/members'],
    ['/accept-invite', '/accept-invite'],
    [null, '/'],
    ['https://evil.example', '/'],
    ['//evil.example', '/'],
    ['/\\evil.example', '/'],
    ['javascript:alert(1)', '/'],
  ])('%s → %s', (next, expected) => {
    expect(safeNext(next)).toBe(expected);
  });
});

describe('tokenFromHash', () => {
  const token = 'aK6fLgGqkjTD6OpQrLy_0123456789-abcdefghij';
  it.each([
    [`#token=${token}`, token],
    ['', undefined],
    ['#token=', undefined],
    ['#token=<script>', undefined],
  ])('%s', (hash, expected) => {
    expect(tokenFromHash(hash)).toBe(expected);
  });
});

describe('readForm', () => {
  function form(fields: Record<string, string>): HTMLFormElement {
    // FormData needs a real form in the browser; in Node, a stand-in with entries works.
    const data = new FormData();
    for (const [k, v] of Object.entries(fields)) data.set(k, v);
    return data as unknown as HTMLFormElement;
  }

  it('validates with the shared schema and reports the first error per field', () => {
    const invalid = form({ email: 'nope', password: '' });
    const valid = form({ email: ' A@Shop.Example ', password: 'x' });
    const original = globalThis.FormData;
    // readForm calls new FormData(form); hand back the stand-in itself.
    globalThis.FormData = function (f: FormData) {
      return f;
    } as unknown as typeof FormData;
    try {
      expect(readForm(loginRequestSchema, invalid)).toEqual({
        ok: false,
        errors: { email: expect.any(String) as string, password: expect.any(String) as string },
      });
      expect(readForm(loginRequestSchema, valid)).toEqual({
        ok: true,
        data: { email: 'a@shop.example', password: 'x' },
      });
    } finally {
      globalThis.FormData = original;
    }
  });
});

describe('describeDevice', () => {
  it.each([
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36',
      'Chrome on Windows',
    ],
    [
      'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/140.0 Safari/537.36 Edg/140.0',
      'Edge on Windows',
    ],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1', 'Safari on iPhone'],
    ['', 'Unknown device'],
  ])('%s', (ua, expected) => {
    expect(describeDevice(ua)).toBe(expected);
  });
});

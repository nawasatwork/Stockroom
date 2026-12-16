import { describe, expect, it } from 'vitest';
import { API_KEY_PREFIX_LENGTH, generateApiKey, looksLikeApiKey } from './api-key.ts';

describe('API key text (ADR 0027)', () => {
  it('has the documented form and is different every time', () => {
    const keys = Array.from({ length: 200 }, generateApiKey);
    for (const key of keys) {
      expect(key).toMatch(/^srk_[0-9A-Za-z]{38}$/);
      expect(looksLikeApiKey(key)).toBe(true);
    }
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('notices one wrong character anywhere, and two swapped ones', () => {
    const key = generateApiKey();
    for (let i = 0; i < key.length; i += 1) {
      const wrong = key[i] === 'x' ? 'y' : 'x';
      expect(looksLikeApiKey(key.slice(0, i) + wrong + key.slice(i + 1))).toBe(false);
    }
    const at = Array.from(key).findIndex((c, i) => i >= 4 && c !== key[i + 1]);
    const swapped = key.slice(0, at) + (key[at + 1] ?? '') + (key[at] ?? '') + key.slice(at + 2);
    expect(looksLikeApiKey(swapped)).toBe(false);
  });

  it.each(['', 'srk_', 'sk_live_abc', ` ${generateApiKey()}`, `${generateApiKey()}\n`])(
    'refuses %j',
    (text) => {
      expect(looksLikeApiKey(text)).toBe(false);
    },
  );

  it('shows only a few of the random characters', () => {
    expect(API_KEY_PREFIX_LENGTH - 'srk_'.length).toBe(4);
  });
});

import { describe, expect, it } from 'vitest';
import { resolveRequestId } from './request-logging.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('resolveRequestId', () => {
  it('reuses a safe incoming ID', () => {
    expect(resolveRequestId('edge-7f3a_91')).toBe('edge-7f3a_91');
  });

  it('generates a UUID when there is no incoming ID', () => {
    expect(resolveRequestId(undefined)).toMatch(UUID);
  });

  it.each([
    ['newline injection', 'abc\n{"level":"fatal","msg":"forged"}'],
    ['too long', 'a'.repeat(65)],
    ['empty', ''],
    ['spaces', 'has spaces'],
  ])('replaces an unsafe ID (%s)', (_name, incoming) => {
    expect(resolveRequestId(incoming)).toMatch(UUID);
  });

  it('replaces a header sent more than once', () => {
    expect(resolveRequestId(['a', 'b'])).toMatch(UUID);
  });
});

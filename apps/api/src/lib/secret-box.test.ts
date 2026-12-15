import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createSecretBox, secretBoxFromSetting, type SecretPlace } from './secret-box.ts';

const newKey = () => randomBytes(32).toString('base64url');
const place: SecretPlace = { orgId: 'org-a', field: 'job.order-token' };

describe('the secret box', () => {
  it('gives back what was sealed, and never the same text twice', () => {
    const box = createSecretBox({ key: newKey() });
    const sealed = box.seal('a secret – with ünïcode', place);
    expect(sealed).toMatch(/^v1\.[0-9a-f]{8}\.[\w-]{16}\.[\w-]+$/);
    expect(sealed).not.toContain('secret');
    expect(box.seal('a secret – with ünïcode', place)).not.toBe(sealed);
    expect(box.open(sealed, place)).toBe('a secret – with ünïcode');
    expect(box.open(box.seal('', place), place)).toBe('');
  });

  it('does not open for another shop or field', () => {
    const box = createSecretBox({ key: newKey() });
    const sealed = box.seal('secret', place);
    expect(() => box.open(sealed, { ...place, orgId: 'org-b' })).toThrow('another place');
    const elsewhere = { ...place, field: 'webhook.secret' } as unknown as SecretPlace;
    expect(() => box.open(sealed, elsewhere)).toThrow('another place');
  });

  it('refuses a changed, shortened or made-up value', () => {
    const box = createSecretBox({ key: newKey() });
    const [version = '', keyId = '', nonce = '', body = ''] = box.seal('secret', place).split('.');
    const flipped = Buffer.from(body, 'base64url');
    flipped[0] = (flipped[0] ?? 0) ^ 1;
    const changed = [version, keyId, nonce, flipped.toString('base64url')].join('.');
    expect(() => box.open(changed, place)).toThrow('Changed');
    // A tag cut short would be easier to forge: only the full 16 bytes count.
    const short = Buffer.from(body, 'base64url').subarray(0, 12).toString('base64url');
    expect(() => box.open([version, keyId, nonce, short].join('.'), place)).toThrow('Changed');
    expect(() => box.open(`${version}.${keyId}`, place)).toThrow('Changed');
    expect(() => box.open('v2.x.y.z', place)).toThrow('Unknown format');
    expect(() => box.open('', place)).toThrow('Unknown format');
  });

  it('opens old values during a rotation, and not after it', () => {
    const [oldKey, key] = [newKey(), newKey()];
    const sealed = createSecretBox({ key: oldKey }).seal('secret', place);
    const rotating = createSecretBox({ key, previousKey: oldKey });
    expect(rotating.open(sealed, place)).toBe('secret');
    const fresh = rotating.seal('new secret', place);
    const rotated = createSecretBox({ key });
    expect(rotated.open(fresh, place)).toBe('new secret');
    expect(() => rotated.open(sealed, place)).toThrow('another key');
  });
});

describe('secretBoxFromSetting', () => {
  it('is null, and says why, when there is no usable key', () => {
    const logger = { warn: vi.fn(), error: vi.fn() };
    expect(secretBoxFromSetting({ status: 'off' }, logger)).toBeNull();
    expect(logger.warn).toHaveBeenCalledOnce();
    expect(secretBoxFromSetting({ status: 'misconfigured', problems: ['x'] }, logger)).toBeNull();
    expect(logger.error).toHaveBeenCalledOnce();
    const on = secretBoxFromSetting({ status: 'on', key: newKey(), previousKey: null }, logger);
    expect(on?.open(on.seal('x', place), place)).toBe('x');
  });
});

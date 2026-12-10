import { describe, expect, it } from 'vitest';
import { CURRENT_COST, hashPassword, needsRehash, verifyPassword } from './password.ts';

const PASSWORD = 'correct horse battery staple';

describe('password hashing (ADR 0011)', () => {
  it('produces an Argon2id PHC string with the current cost', async () => {
    const hash = await hashPassword(PASSWORD);
    expect(hash).toMatch(
      new RegExp(
        `^\\$argon2id\\$v=19\\$m=${String(CURRENT_COST.memory)},t=${String(CURRENT_COST.passes)},p=${String(CURRENT_COST.parallelism)}\\$[A-Za-z0-9+/]{22}\\$[A-Za-z0-9+/]{43}$`,
      ),
    );
    expect(hash).not.toContain(PASSWORD);
  });

  it('uses a fresh salt every time', async () => {
    expect(await hashPassword(PASSWORD)).not.toBe(await hashPassword(PASSWORD));
  });

  it('verifies the right password and rejects others', async () => {
    const hash = await hashPassword(PASSWORD);
    expect(await verifyPassword(PASSWORD, hash)).toBe(true);
    expect(await verifyPassword(`${PASSWORD} `, hash)).toBe(false);
    expect(await verifyPassword('', hash)).toBe(false);
  });

  it('treats canonically equal Unicode as the same password (NFC)', async () => {
    const composed = 'café-password-1'; // é as one code point
    const decomposed = 'café-password-1'; // e + combining accent
    expect(await verifyPassword(decomposed, await hashPassword(composed))).toBe(true);
  });

  it('treats a malformed stored hash as a mismatch, not an error', async () => {
    expect(await verifyPassword(PASSWORD, 'not-a-hash')).toBe(false);
    expect(await verifyPassword(PASSWORD, '$2b$10$bcrypt-style')).toBe(false);
  });

  it('flags hashes made with another cost for upgrade', async () => {
    expect(needsRehash(await hashPassword(PASSWORD))).toBe(false);
    const older = (await hashPassword(PASSWORD)).replace(/m=\d+,t=\d+/, 'm=9216,t=4');
    expect(needsRehash(older)).toBe(true);
  });

  it('verifies a hash made with another cost (parameters are read from the hash)', async () => {
    const hash = await hashPassword(PASSWORD);
    // Same salt and output, different declared cost: must recompute with the declared one.
    const relabelled = hash.replace(/m=\d+/, 'm=9216');
    expect(await verifyPassword(PASSWORD, relabelled)).toBe(false);
  });
});

// Password hashing with Argon2id from node:crypto (ADR 0011).
//
// Stored format is the PHC string used by every Argon2 library:
//   $argon2id$v=19$m=19456,t=2,p=1$<salt>$<hash>      (salt and hash: base64, no padding)
// The parameters travel with each hash, so they can be raised later without breaking
// existing passwords: needsRehash() spots old ones and login upgrades them.
import { argon2, randomBytes, timingSafeEqual, type Argon2Parameters } from 'node:crypto';
import { promisify } from 'node:util';

const argon2Async = promisify(argon2);

interface Argon2Cost {
  /** Memory in KiB. */
  memory: number;
  /** Iterations over that memory. */
  passes: number;
  /** Lanes. 1: a function instance has little CPU parallelism to offer. */
  parallelism: number;
}

/**
 * 64 MiB, 3 passes, 1 lane: RFC 9106's second recommended setting, well above OWASP's
 * minimum (19 MiB, 2 passes). Measured in production (sin1) the minimum took about 55 ms,
 * far under the 250 ms target, so the cost was raised: about 240 ms expected (ADR 0011).
 */
export const CURRENT_COST: Readonly<Argon2Cost> = { memory: 65_536, passes: 3, parallelism: 1 };

const SALT_BYTES = 16;
const HASH_BYTES = 32;
const PHC = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/;

/** Hashes a new password with a fresh random salt and the current cost. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const hash = await derive(password, salt, CURRENT_COST, HASH_BYTES);
  const { memory, passes, parallelism } = CURRENT_COST;
  return `$argon2id$v=19$m=${String(memory)},t=${String(passes)},p=${String(parallelism)}$${b64(salt)}$${b64(hash)}`;
}

/**
 * True if `password` matches the stored hash. Recomputes the hash with the stored salt and
 * cost, then compares in constant time, so the time taken reveals nothing about how many
 * bytes matched. A malformed stored hash counts as a mismatch, never as an error.
 */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parsed = parse(stored);
  if (parsed === undefined) return false;
  const candidate = await derive(password, parsed.salt, parsed.cost, parsed.hash.length);
  return timingSafeEqual(candidate, parsed.hash);
}

/** True if a stored hash was made with a different cost than today's. */
export function needsRehash(stored: string): boolean {
  const parsed = parse(stored);
  if (parsed === undefined) return true;
  const { memory, passes, parallelism } = parsed.cost;
  return (
    memory !== CURRENT_COST.memory ||
    passes !== CURRENT_COST.passes ||
    parallelism !== CURRENT_COST.parallelism
  );
}

let dummyHash: Promise<string> | undefined;

/**
 * Burns the same time as a real check. Used when the email is unknown, so "no such user"
 * and "wrong password" take about as long. Without it, a fast "no such user" reply would
 * reveal which emails have accounts (ADR 0011).
 */
export async function verifyAgainstDummy(password: string): Promise<void> {
  dummyHash ??= hashPassword(randomBytes(16).toString('hex'));
  await verifyPassword(password, await dummyHash);
}

async function derive(
  password: string,
  salt: Buffer,
  cost: Argon2Cost,
  tagLength: number,
): Promise<Buffer> {
  const parameters: Argon2Parameters = {
    // NFC normalisation: "é" typed as one character or as "e" + accent is the same password.
    message: password.normalize('NFC'),
    nonce: salt,
    tagLength,
    ...cost,
  };
  return argon2Async('argon2id', parameters);
}

function parse(stored: string): { cost: Argon2Cost; salt: Buffer; hash: Buffer } | undefined {
  const match = PHC.exec(stored);
  if (match === null) return undefined;
  const [, m, t, p, salt, hash] = match;
  if (m === undefined || t === undefined || p === undefined) return undefined;
  if (salt === undefined || hash === undefined) return undefined;
  return {
    cost: { memory: Number(m), passes: Number(t), parallelism: Number(p) },
    salt: Buffer.from(salt, 'base64'),
    hash: Buffer.from(hash, 'base64'),
  };
}

/** PHC strings use standard base64 without "=" padding. */
function b64(bytes: Buffer): string {
  return bytes.toString('base64').replace(/=+$/, '');
}

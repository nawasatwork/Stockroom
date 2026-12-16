// The text of an API key (ADR 0027): `srk_`, 32 random characters, 6 check characters.
import { createHash, randomInt } from 'node:crypto';

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const BASE = BigInt(ALPHABET.length);
const RANDOM_LENGTH = 32;
const CHECK_LENGTH = 6;
const SHAPE = /^srk_[0-9A-Za-z]{38}$/;

/** How much of a key the dashboard shows: enough to tell a shop's keys apart. */
export const API_KEY_PREFIX_LENGTH = 8;

export function generateApiKey(): string {
  // randomInt is uniform. A random byte modulo 62 would favour the first letters.
  const random = Array.from(
    { length: RANDOM_LENGTH },
    () => ALPHABET[randomInt(ALPHABET.length)],
  ).join('');
  const start = `srk_${random}`;
  return start + checkCharacters(start);
}

/**
 * Could this be a key of ours? Answers without the database. It proves nothing about who
 * made it: anyone can work out check characters. It catches mistakes, not attacks.
 */
export function looksLikeApiKey(text: string): boolean {
  if (!SHAPE.test(text)) return false;
  const start = text.slice(0, -CHECK_LENGTH);
  return text === start + checkCharacters(start);
}

function checkCharacters(text: string): string {
  let rest = createHash('sha256').update(text).digest().readBigUInt64BE(0);
  let characters = '';
  for (let i = 0; i < CHECK_LENGTH; i += 1) {
    characters += ALPHABET[Number(rest % BASE)] ?? '';
    rest /= BASE;
  }
  return characters;
}

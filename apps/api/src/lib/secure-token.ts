// Random tokens that are handed to a user once (refresh tokens, and later email
// verification, password reset and invite links) and stored only as a hash.
import { createHash, randomBytes } from 'node:crypto';

/** 32 random bytes (256 bits), base64url: safe in cookies and URLs without escaping. */
export function generateToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * SHA-256 of a token, hex. This is what the database stores, so a database leak reveals
 * no usable token.
 *
 * Why a fast hash is fine here, unlike for passwords: these tokens are 256 random bits.
 * Guessing one is hopeless however fast the hash is. Passwords are chosen by people and
 * guessable, which is why they need slow Argon2 (ADR 0011).
 */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

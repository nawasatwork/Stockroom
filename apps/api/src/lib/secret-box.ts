// Encrypts the secrets we must be able to read back (ADR 0026): tokens waiting in a job,
// webhook secrets, and later FTP passwords. Anything that only has to be recognised is
// hashed instead (secure-token.ts).
//
// AES-256-GCM: the value is unreadable without the key, and a changed one is refused. Each
// value is bound to its shop and field, so one copied to another record doesn't open.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { EncryptionSetting } from '../config/env.ts';

/** Where a value belongs. The same pair is needed to open it. */
export interface SecretPlace {
  orgId: string;
  field: 'job.order-token' | 'webhook.secret';
}

export interface SecretBox {
  /** "v1.<key id>.<nonce>.<ciphertext and tag>", base64url. Different every time. */
  seal(plain: string, place: SecretPlace): string;
  /** Throws SecretBoxError for another place, an unknown key or a changed value. */
  open(sealed: string, place: SecretPlace): string;
}

/** Says what went wrong, never anything about the value. */
export class SecretBoxError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SecretBoxError';
  }
}

const VERSION = 'v1';
const ALGORITHM = 'aes-256-gcm';
/** GCM's standard sizes (NIST SP 800-38D). */
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/**
 * Seals with `key`; opens with `key` or `previousKey`. Both are 32 bytes in base64url.
 * The key id in each value says which one it needs.
 */
export function createSecretBox({
  key,
  previousKey = null,
}: {
  key: string;
  previousKey?: string | null;
}): SecretBox {
  const current = readKey(key);
  const keys = new Map([current, ...(previousKey === null ? [] : [readKey(previousKey)])]);
  const [currentId, currentKey] = current;

  return {
    seal(plain, place) {
      const nonce = randomBytes(NONCE_BYTES);
      const cipher = createCipheriv(ALGORITHM, currentKey, nonce, { authTagLength: TAG_BYTES });
      cipher.setAAD(boundTo(place));
      const body = Buffer.concat([
        cipher.update(plain, 'utf8'),
        cipher.final(),
        cipher.getAuthTag(),
      ]);
      const parts = [VERSION, currentId, nonce.toString('base64url'), body.toString('base64url')];
      return parts.join('.');
    },
    open(sealed, place) {
      const [version, keyId = '', nonce = '', rest = ''] = sealed.split('.');
      if (version !== VERSION) throw new SecretBoxError('Unknown format');
      const secretKey = keys.get(keyId);
      if (secretKey === undefined) throw new SecretBoxError('Encrypted with another key');
      const body = Buffer.from(rest, 'base64url');
      try {
        const decipher = createDecipheriv(ALGORITHM, secretKey, Buffer.from(nonce, 'base64url'), {
          authTagLength: TAG_BYTES,
        });
        decipher.setAAD(boundTo(place));
        decipher.setAuthTag(body.subarray(-TAG_BYTES));
        const plain = [decipher.update(body.subarray(0, -TAG_BYTES)), decipher.final()];
        return Buffer.concat(plain).toString('utf8');
      } catch (error) {
        throw new SecretBoxError('Changed, or from another place', { cause: error });
      }
    },
  };
}

/** The box, or null when encryption is off, with a log line saying why. */
export function secretBoxFromSetting(
  setting: EncryptionSetting,
  logger: { warn(message: string): void; error(details: object, message: string): void },
): SecretBox | null {
  switch (setting.status) {
    case 'on':
      return createSecretBox(setting);
    case 'off':
      logger.warn(
        'DATA_ENCRYPTION_KEY not set: webhooks are off, and order emails have no order link',
      );
      return null;
    case 'misconfigured':
      logger.error(
        { problems: setting.problems },
        'DATA_ENCRYPTION_KEY is invalid: features that store secrets are off until it is fixed',
      );
      return null;
  }
}

function readKey(encoded: string): [id: string, key: Buffer] {
  const key = Buffer.from(encoded, 'base64url');
  if (key.length !== 32) throw new Error('An encryption key must be 32 bytes');
  // A name for the key, not a secret: enough of a hash to tell two keys apart.
  return [createHash('sha256').update('key-id:').update(key).digest('hex').slice(0, 8), key];
}

/** Authenticated but not stored: opening fails unless the reader names the same place. */
function boundTo({ orgId, field }: SecretPlace): Buffer {
  return Buffer.from(`${VERSION}:${orgId}:${field}`, 'utf8');
}

// An in-memory stand-in for S3 storage in API tests. Its upload URLs carry the signed type
// and size, and `upload` refuses anything else, as RustFS and B2 do (see storage.test.ts,
// which checks the real client against RustFS).
import { StorageError, type ObjectStorage } from '../../src/lib/storage.ts';

export const MEMORY_STORAGE_ORIGIN = 'https://storage.test';

export interface MemoryStorage extends ObjectStorage {
  readonly objects: Map<string, { bytes: Uint8Array; contentType: string }>;
  /** What the browser's PUT does: 200 if the type and size are the ones signed, else 403. */
  upload(url: string, bytes: Uint8Array, contentType: string): number;
  /** Puts an object directly, bypassing the signed checks (a tampered upload). */
  put(key: string, bytes: Uint8Array, contentType: string): void;
  /** Makes every call fail as if storage were down. */
  setDown(down: boolean): void;
}

export function createMemoryStorage(): MemoryStorage {
  const objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  let down = false;
  const check = () => {
    if (down) throw new StorageError('Storage is down (test)');
  };
  const keyOf = (url: URL) => decodeURIComponent(url.pathname.replace(/^\/bucket\//, ''));

  return {
    origin: MEMORY_STORAGE_ORIGIN,
    objects,

    presignUpload(key, { contentType, size }, expiresInSeconds) {
      check();
      const url = new URL(`${MEMORY_STORAGE_ORIGIN}/bucket/${key}`);
      url.searchParams.set('type', contentType);
      url.searchParams.set('size', String(size));
      url.searchParams.set('expires', String(expiresInSeconds));
      return Promise.resolve(url.toString());
    },

    signedReadUrl(key, now = new Date()) {
      return Promise.resolve(
        `${MEMORY_STORAGE_ORIGIN}/bucket/${key}?day=${now.toISOString().slice(0, 10)}`,
      );
    },

    head(key) {
      check();
      const object = objects.get(key);
      return Promise.resolve(
        object === undefined
          ? null
          : { size: object.bytes.length, contentType: object.contentType },
      );
    },

    readStart(key, bytes) {
      check();
      return Promise.resolve(objects.get(key)?.bytes.slice(0, bytes) ?? null);
    },

    remove(key) {
      check();
      objects.delete(key);
      return Promise.resolve();
    },

    upload(url, bytes, contentType) {
      const parsed = new URL(url);
      if (
        parsed.searchParams.get('type') !== contentType ||
        parsed.searchParams.get('size') !== String(bytes.length)
      ) {
        return 403;
      }
      objects.set(keyOf(parsed), { bytes, contentType });
      return 200;
    },

    put(key, bytes, contentType) {
      objects.set(key, { bytes, contentType });
    },

    setDown(value) {
      down = value;
    },
  };
}

/** Tiny files with real signatures (only the first bytes matter to the checks). */
export const SAMPLE_IMAGES = {
  png: new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...new Array<number>(40).fill(1),
  ]),
  jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array<number>(40).fill(2)]),
  webp: new Uint8Array([
    0x52,
    0x49,
    0x46,
    0x46,
    0x24,
    0,
    0,
    0,
    0x57,
    0x45,
    0x42,
    0x50,
    ...new Array<number>(36).fill(3),
  ]),
  /** HTML pretending to be a PNG. */
  fake: new TextEncoder().encode('<html><script>alert(1)</script></html>'),
};

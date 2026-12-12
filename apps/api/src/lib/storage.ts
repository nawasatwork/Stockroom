// Product images in S3-compatible storage (ADR 0018): RustFS locally and in CI, Backblaze
// B2 in production, through one code path. Requests and presigned URLs are signed with
// SigV4 by aws4fetch; nothing else talks to storage.
//
// The bucket is private. Browsers upload with a presigned PUT whose type and size are
// signed in, and read with presigned GETs that the API hands out.
import { createHash } from 'node:crypto';
import { AwsClient, AwsV4Signer } from 'aws4fetch';

export interface StoredObject {
  size: number;
  contentType: string;
}

export interface ObjectStorage {
  /** Where browsers upload to and load images from (CSP `img-src`/`connect-src`, CORS). */
  readonly origin: string;
  /** A URL the browser can PUT exactly this type and size to, until it expires. */
  presignUpload(
    key: string,
    file: { contentType: string; size: number },
    expiresInSeconds: number,
  ): Promise<string>;
  /**
   * A URL to read the object. Signed as of the start of the UTC day and valid for 7 days,
   * so it is the same all day and browsers can cache the image.
   */
  signedReadUrl(key: string, now?: Date): Promise<string>;
  /** Size and type of a stored object; null if there is none. */
  head(key: string): Promise<StoredObject | null>;
  /** The first `bytes` bytes (fewer if the object is smaller); null if there is none. */
  readStart(key: string, bytes: number): Promise<Uint8Array | null>;
  /** Deletes the object; deleting one that doesn't exist is fine. */
  remove(key: string): Promise<void>;
}

export interface S3Config {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

/**
 * Image storage as configured (config/env.ts). Storage is optional, so wrong settings
 * don't stop the API: they turn image uploads off, like no settings at all, but loudly
 * (an error at startup and `misconfigured` on /api/ready). A typo in S3_REGION once took
 * the whole API down (docs/blog/m2-notes.md, "One typo, whole API down").
 */
export type StorageSetting =
  | { status: 'off' }
  | { status: 'on'; config: S3Config }
  /** `problems` name the variables and rules, never the values. */
  | { status: 'misconfigured'; problems: readonly string[] };

/** The storage client for the setting, or null (uploads answer 503); logs why it's off. */
export function storageFromSetting(
  setting: StorageSetting,
  logger: { warn(message: string): void; error(details: object, message: string): void },
): ObjectStorage | null {
  switch (setting.status) {
    case 'on':
      return createS3Storage(setting.config);
    case 'off':
      logger.warn('S3_* not set: image uploads are off');
      return null;
    case 'misconfigured':
      logger.error(
        { problems: setting.problems },
        'S3_* settings are invalid: image uploads are off until they are fixed',
      );
      return null;
  }
}

/** Storage failed or is unreachable. Callers turn it into a 503. */
export class StorageError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'StorageError';
  }
}

const READ_URL_SECONDS = 7 * 24 * 60 * 60; // SigV4's maximum
const REQUEST_TIMEOUT_MS = 10_000;

export function createS3Storage(config: S3Config): ObjectStorage {
  const credentials = {
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    service: 's3',
    region: config.region,
  };
  // The derived signing key only changes daily; share its cache between all signatures.
  const cache = new Map<string, ArrayBuffer>();
  // aws4fetch retries 5xx and 429 ten times by default: far too long inside a request.
  const client = new AwsClient({ ...credentials, cache, retries: 1 });

  /** Path-style (`endpoint/bucket/key`): works on RustFS and B2 alike. */
  function objectUrl(key: string): URL {
    const path = key.split('/').map(encodeURIComponent).join('/');
    return new URL(`${config.endpoint}/${config.bucket}/${path}`);
  }

  async function send(key: string, init: RequestInit): Promise<Response> {
    try {
      return await client.fetch(objectUrl(key).toString(), {
        ...init,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      throw new StorageError(`Storage request failed: ${init.method ?? 'GET'}`, { cause: error });
    }
  }

  function unexpected(response: Response, what: string): StorageError {
    return new StorageError(`Storage answered ${String(response.status)} to ${what}`);
  }

  return {
    origin: new URL(config.endpoint).origin,

    async presignUpload(key, { contentType, size }, expiresInSeconds) {
      const url = objectUrl(key);
      url.searchParams.set('X-Amz-Expires', String(expiresInSeconds));
      const signer = new AwsV4Signer({
        ...credentials,
        cache,
        method: 'PUT',
        url: url.toString(),
        // allHeaders: aws4fetch leaves Content-Type and Content-Length out of the signature
        // by default; signing them in means storage refuses any other type or size.
        headers: { 'Content-Type': contentType, 'Content-Length': String(size) },
        signQuery: true,
        allHeaders: true,
      });
      return (await signer.sign()).url.toString();
    },

    async signedReadUrl(key, now = new Date()) {
      const url = objectUrl(key);
      url.searchParams.set('X-Amz-Expires', String(READ_URL_SECONDS));
      const signer = new AwsV4Signer({
        ...credentials,
        cache,
        method: 'GET',
        url: url.toString(),
        signQuery: true,
        datetime: `${now.toISOString().slice(0, 10).replaceAll('-', '')}T000000Z`,
      });
      return (await signer.sign()).url.toString();
    },

    async head(key) {
      const response = await send(key, { method: 'HEAD' });
      if (response.status === 404) return null;
      if (!response.ok) throw unexpected(response, 'HEAD');
      return {
        size: Number(response.headers.get('content-length') ?? Number.NaN),
        contentType: response.headers.get('content-type') ?? '',
      };
    },

    async readStart(key, bytes) {
      // Range may be ignored (B2 doesn't document it); the stream is cut off either way.
      const response = await send(key, { headers: { Range: `bytes=0-${String(bytes - 1)}` } });
      if (response.status === 404) {
        await response.body?.cancel();
        return null;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw unexpected(response, 'GET');
      }
      return readAtMost(response, bytes);
    },

    async remove(key) {
      const response = await send(key, { method: 'DELETE' });
      await response.body?.cancel();
      if (!response.ok && response.status !== 404) throw unexpected(response, 'DELETE');
    },
  };
}

async function readAtMost(response: Response, limit: number): Promise<Uint8Array> {
  const reader: ReadableStreamDefaultReader<Uint8Array> | undefined = response.body?.getReader();
  const out = new Uint8Array(limit);
  let length = 0;
  if (reader === undefined) return out.subarray(0, 0);
  try {
    while (length < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = value.subarray(0, limit - length);
      out.set(take, length);
      length += take.length;
    }
  } finally {
    await reader.cancel();
  }
  return out.subarray(0, length);
}

/** Which image the first bytes are, judged by their signature ("magic number"). */
export function sniffImageType(
  start: Uint8Array,
): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  const has = (offset: number, bytes: number[]) =>
    bytes.every((byte, i) => start[offset + i] === byte);
  if (has(0, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (has(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  // "RIFF", 4 bytes of length, "WEBP".
  if (has(0, [0x52, 0x49, 0x46, 0x46]) && has(8, [0x57, 0x45, 0x42, 0x50])) return 'image/webp';
  return null;
}

/** Bytes needed by sniffImageType. */
export const SNIFF_BYTES = 16;

// ---------------------------------------------------------------------------------------
// Bucket set-up, for scripts/storage-setup.ts (not used by the API at runtime).

/** Creates the bucket unless it exists. Locally only: on B2 the bucket is made in its UI. */
export async function ensureBucket(config: S3Config): Promise<'created' | 'exists'> {
  const client = new AwsClient({ ...s3Credentials(config), retries: 1 });
  const url = `${config.endpoint}/${config.bucket}`;
  const head = await client.fetch(url, { method: 'HEAD' });
  if (head.ok) return 'exists';
  const created = await client.fetch(url, { method: 'PUT' });
  if (!created.ok) {
    throw new StorageError(
      `Creating the bucket failed: ${String(created.status)} ${await created.text()}`,
    );
  }
  return 'created';
}

/**
 * Lets the dashboard's origins upload (PUT) and read (GET) in the browser. Replaces the
 * bucket's CORS rules, so running it again with the same origins changes nothing.
 */
export async function putBucketCors(config: S3Config, origins: readonly string[]): Promise<void> {
  const client = new AwsClient({ ...s3Credentials(config), retries: 1 });
  const body = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<CORSConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/">',
    '<CORSRule>',
    ...origins.map((origin) => `<AllowedOrigin>${escapeXml(origin)}</AllowedOrigin>`),
    '<AllowedMethod>GET</AllowedMethod>',
    '<AllowedMethod>HEAD</AllowedMethod>',
    '<AllowedMethod>PUT</AllowedMethod>',
    '<AllowedHeader>content-type</AllowedHeader>',
    '<MaxAgeSeconds>3600</MaxAgeSeconds>',
    '</CORSRule>',
    '</CORSConfiguration>',
  ].join('');
  const response = await client.fetch(`${config.endpoint}/${config.bucket}?cors`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/xml',
      // S3 requires a checksum of the CORS document.
      'Content-MD5': createHash('md5').update(body).digest('base64'),
    },
    body,
  });
  if (!response.ok) {
    throw new StorageError(
      `Setting CORS failed: ${String(response.status)} ${await response.text()}`,
    );
  }
}

function s3Credentials(config: S3Config) {
  return {
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    service: 's3',
    region: config.region,
  };
}

function escapeXml(text: string): string {
  return text.replace(/[<>&'"]/g, (c) => `&#${String(c.charCodeAt(0))};`);
}

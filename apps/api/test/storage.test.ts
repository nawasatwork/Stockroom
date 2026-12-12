// The S3 client (ADR 0018). The signature checks run everywhere; the rest needs a real
// S3-compatible server: set TEST_S3_ENDPOINT (CI runs RustFS; locally `pnpm infra:up` and
// TEST_S3_ENDPOINT=http://localhost:9000). Each run uses its own bucket.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createS3Storage,
  ensureBucket,
  putBucketCors,
  sniffImageType,
  storageFromSetting,
  type S3Config,
} from '../src/lib/storage.ts';
import { SAMPLE_IMAGES } from './helpers/memory-storage.ts';

describe('storageFromSetting', () => {
  function recorder() {
    const logged: string[] = [];
    return {
      logged,
      logger: {
        warn: (message: string) => logged.push(`warn: ${message}`),
        error: (details: object, message: string) =>
          logged.push(`error: ${message} ${JSON.stringify(details)}`),
      },
    };
  }

  it('gives a client when on, and none (with a log line saying why) otherwise', () => {
    const on = recorder();
    const config = {
      endpoint: 'https://s3.example.com',
      region: 'r',
      bucket: 'b',
      accessKeyId: 'k',
      secretAccessKey: 's',
    };
    expect(storageFromSetting({ status: 'on', config }, on.logger)?.origin).toBe(
      'https://s3.example.com',
    );
    expect(on.logged).toEqual([]);

    const off = recorder();
    expect(storageFromSetting({ status: 'off' }, off.logger)).toBeNull();
    expect(off.logged).toEqual(['warn: S3_* not set: image uploads are off']);

    const wrong = recorder();
    const problems = ['S3_REGION: Must be a region like us-west-004'];
    expect(storageFromSetting({ status: 'misconfigured', problems }, wrong.logger)).toBeNull();
    expect(wrong.logged).toEqual([
      `error: S3_* settings are invalid: image uploads are off until they are fixed {"problems":["S3_REGION: Must be a region like us-west-004"]}`,
    ]);
  });
});

describe('sniffImageType', () => {
  it('knows JPEG, PNG and WebP by their first bytes, and nothing else', () => {
    expect(sniffImageType(SAMPLE_IMAGES.jpeg)).toBe('image/jpeg');
    expect(sniffImageType(SAMPLE_IMAGES.png)).toBe('image/png');
    expect(sniffImageType(SAMPLE_IMAGES.webp)).toBe('image/webp');
    expect(sniffImageType(SAMPLE_IMAGES.fake)).toBeNull();
    expect(
      sniffImageType(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg">')),
    ).toBeNull();
    // "RIFF" alone is also WAV or AVI.
    expect(sniffImageType(new TextEncoder().encode('RIFF\0\0\0\0WAVEfmt '))).toBeNull();
    expect(sniffImageType(new Uint8Array(0))).toBeNull();
  });
});

describe('signed read URLs', () => {
  const storage = createS3Storage({
    endpoint: 'https://s3.us-west-004.backblazeb2.com',
    region: 'us-west-004',
    bucket: 'images',
    accessKeyId: 'key-id',
    secretAccessKey: 'secret',
  });

  it('are the same all day and change the next day, so browsers can cache images', async () => {
    const key = 'orgs/a/products/b/c';
    const morning = await storage.signedReadUrl(key, new Date('2026-12-12T00:00:01Z'));
    const night = await storage.signedReadUrl(key, new Date('2026-12-12T23:59:59Z'));
    const tomorrow = await storage.signedReadUrl(key, new Date('2026-12-13T00:00:01Z'));
    expect(morning).toBe(night);
    expect(tomorrow).not.toBe(morning);
    const url = new URL(morning);
    expect(url.origin + url.pathname).toBe(`https://s3.us-west-004.backblazeb2.com/images/${key}`);
    expect(url.searchParams.get('X-Amz-Date')).toBe('20261212T000000Z');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('604800');
    expect(url.searchParams.get('X-Amz-Credential')).toBe(
      'key-id/20261212/us-west-004/s3/aws4_request',
    );
    expect(morning).not.toContain('secret');
  });

  it('sign the type and size into upload URLs', async () => {
    const url = new URL(
      await storage.presignUpload('k', { contentType: 'image/png', size: 123 }, 300),
    );
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('content-length;content-type;host');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('300');
  });
});

const endpoint = process.env.TEST_S3_ENDPOINT;

describe.runIf(endpoint)('S3 storage (live server)', () => {
  const config: S3Config = {
    endpoint: endpoint ?? '',
    region: 'us-east-1',
    bucket: `test-${randomBytes(6).toString('hex')}`,
    accessKeyId: process.env.TEST_S3_ACCESS_KEY_ID ?? 'rustfsadmin',
    secretAccessKey: process.env.TEST_S3_SECRET_ACCESS_KEY ?? 'rustfsadmin',
  };
  const storage = createS3Storage(config);
  const origin = 'http://localhost:5173';
  const png = SAMPLE_IMAGES.png;
  const put = (url: string, body: Uint8Array, contentType: string) =>
    fetch(url, { method: 'PUT', headers: { 'Content-Type': contentType }, body });

  beforeAll(async () => {
    expect(await ensureBucket(config)).toBe('created');
    expect(await ensureBucket(config)).toBe('exists');
    await putBucketCors(config, [origin]);
  });

  afterAll(async () => {
    // The bucket is left behind; it is empty and named for this run.
    await storage.remove('upload');
  });

  it('accepts an upload of exactly the signed type and size, and nothing else', async () => {
    const url = await storage.presignUpload(
      'upload',
      { contentType: 'image/png', size: png.length },
      300,
    );
    expect((await put(url, new Uint8Array(png.length + 1), 'image/png')).status).toBe(403);
    expect((await put(url, png, 'text/html')).status).toBe(403);
    expect((await put(url, png, 'image/png')).status).toBe(200);

    expect(await storage.head('upload')).toEqual({ size: png.length, contentType: 'image/png' });
    const start = await storage.readStart('upload', 16);
    expect(start === null ? null : sniffImageType(start)).toBe('image/png');
    expect(start).toHaveLength(16);
  });

  it('serves objects only through signed URLs', async () => {
    const signed = await fetch(await storage.signedReadUrl('upload'));
    expect(signed.status).toBe(200);
    expect(new Uint8Array(await signed.arrayBuffer())).toEqual(png);
    const unsigned = await fetch(`${config.endpoint}/${config.bucket}/upload`);
    await unsigned.body?.cancel();
    expect(unsigned.status).toBe(403);
  });

  it("lets the dashboard's origin upload from a browser, and no other", async () => {
    const url = await storage.presignUpload('cors', { contentType: 'image/png', size: 1 }, 300);
    const preflight = (from: string) =>
      fetch(url, {
        method: 'OPTIONS',
        headers: {
          Origin: from,
          'Access-Control-Request-Method': 'PUT',
          'Access-Control-Request-Headers': 'content-type',
        },
      });
    const allowed = await preflight(origin);
    expect(allowed.headers.get('access-control-allow-origin')).toBe(origin);
    const other = await preflight('https://evil.example');
    expect(other.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('refuses an upload URL once it has expired', async () => {
    const url = await storage.presignUpload(
      'late',
      { contentType: 'image/png', size: png.length },
      1,
    );
    await new Promise((resolve) => setTimeout(resolve, 2100));
    expect((await put(url, png, 'image/png')).status).toBe(403);
  });

  it('deletes objects, and deleting a missing one is fine', async () => {
    const url = await storage.presignUpload(
      'gone',
      { contentType: 'image/png', size: png.length },
      300,
    );
    expect((await put(url, png, 'image/png')).status).toBe(200);
    await storage.remove('gone');
    expect(await storage.head('gone')).toBeNull();
    expect(await storage.readStart('gone', 16)).toBeNull();
    await storage.remove('gone');
  });
});

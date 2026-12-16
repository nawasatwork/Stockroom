// The real production entry (src/serverless.ts) against a real MongoDB replica set and
// Redis: proves that connections open lazily on the first request and are then reused.
import type { Express } from 'express';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startMongoReplicaSet } from './helpers/mongo.ts';

describe.runIf(process.env.TEST_REDIS_URL)('serverless entry (live dependencies)', () => {
  let replSet: MongoMemoryReplSet;
  let app: Express;

  beforeAll(async () => {
    replSet = await startMongoReplicaSet();
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('LOG_LEVEL', 'silent');
    vi.stubEnv('MONGODB_URI', replSet.getUri('stockroom_test'));
    vi.stubEnv('REDIS_URL', process.env.TEST_REDIS_URL ?? '');
    vi.stubEnv('APP_ORIGIN', 'https://stockroom.example.com');
    vi.stubEnv('ACCESS_TOKEN_SECRET', 'serverless-test-secret-0123456789abcdef');
    // Never used here (no request sends mail); production config just requires them.
    vi.stubEnv('MAIL_TRANSPORT', 'resend');
    vi.stubEnv('RESEND_API_KEY', 're_test_not_a_real_key');
    // The 2026-12-12 outage: all five storage settings, one of them wrong. The API must
    // still start; only image uploads are off, and /api/ready says so.
    vi.stubEnv('S3_ENDPOINT', 'https://s3.eu-central-003.backblazeb2.com');
    vi.stubEnv('S3_REGION', 'EU Central 003');
    vi.stubEnv('S3_BUCKET', 'stockroom-images');
    vi.stubEnv('S3_ACCESS_KEY_ID', 'key-id');
    vi.stubEnv('S3_SECRET_ACCESS_KEY', 'not-a-real-secret');
    // Imported after the environment is set, because the module reads it on load.
    ({ app } = await import('../src/serverless.ts'));
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await mongoose.disconnect();
    await replSet.stop();
  });

  it('is not connected before the first request', () => {
    expect(mongoose.connection.readyState).toBe(mongoose.ConnectionStates.disconnected);
  });

  it('connects on the first request and reports ready, with broken image storage only reported', async () => {
    const res = await request(app).get('/api/ready');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: 'ready',
      checks: { mongo: 'up', redis: 'up' },
      features: {
        images: 'misconfigured',
        schedule: 'off',
        payments: 'off',
        encryption: 'off',
        errorReports: 'off',
        liveUpdates: 'on',
      },
    });
  });

  it('reuses the connection for concurrent requests', async () => {
    const connectSpy = vi.spyOn(mongoose, 'connect');
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => request(app).get('/api/ready')),
    );
    expect(responses.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(connectSpy).not.toHaveBeenCalled();
  });
});

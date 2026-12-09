import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectMongo, disconnectMongo, mongoReadinessCheck } from '../src/db/mongo.ts';
import { createRedis, redisReadinessCheck } from '../src/db/redis.ts';
import { captureLogger } from './helpers/capture-logger.ts';
import { startMongoReplicaSet } from './helpers/mongo.ts';

describe('MongoDB', () => {
  let replSet: MongoMemoryReplSet;
  let connection: mongoose.Connection;

  beforeAll(async () => {
    replSet = await startMongoReplicaSet();
    connection = await connectMongo(replSet.getUri('stockroom_test'), captureLogger().logger);
  });

  afterAll(async () => {
    await disconnectMongo();
    await replSet.stop();
  });

  it('passes the readiness check when connected', async () => {
    await expect(mongoReadinessCheck(connection).check()).resolves.toBeUndefined();
  });

  it('supports multi-document transactions (ADR 0003)', async () => {
    const Item = mongoose.model('TxItem', new mongoose.Schema({ n: Number }));
    await Item.createCollection();

    await connection.transaction(async (session) => {
      await Item.create([{ n: 1 }], { session });
    });
    await expect(
      connection.transaction(async (session) => {
        await Item.create([{ n: 2 }], { session });
        throw new Error('abort');
      }),
    ).rejects.toThrow('abort');

    // Only the committed transaction's write exists.
    expect(await Item.find({}, { _id: 0, n: 1 }).lean()).toEqual([{ n: 1 }]);
  });

  it('fails the readiness check after disconnecting', async () => {
    await disconnectMongo();
    await expect(mongoReadinessCheck(connection).check()).rejects.toThrow(/not connected/);
  });
});

// Needs a real Redis: set TEST_REDIS_URL (CI provides one; locally `pnpm infra:up` and
// TEST_REDIS_URL=redis://localhost:6379).
describe.runIf(process.env.TEST_REDIS_URL)('Redis (live server)', () => {
  it('connects and passes the readiness check', async () => {
    const redis = createRedis(process.env.TEST_REDIS_URL ?? '', captureLogger().logger);
    await redis.connect();
    await expect(redisReadinessCheck(redis).check()).resolves.toBe('PONG');
    await redis.quit();
  });
});

describe('Redis', () => {
  it('fails fast at startup when the server is unreachable', async () => {
    // Port 1 on localhost: nothing listens there, so the connection is refused at once.
    const redis = createRedis('redis://127.0.0.1:1', captureLogger().logger);
    redis.options.retryStrategy = () => null; // don't retry in this test
    await expect(redis.connect()).rejects.toThrow();
    await expect(redisReadinessCheck(redis).check()).rejects.toThrow();
    redis.disconnect();
  });
});

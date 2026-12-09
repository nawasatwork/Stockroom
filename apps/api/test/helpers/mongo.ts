// A throwaway MongoDB replica set for tests: real transactions, no Docker needed.
// The MongoDB version comes from "config.mongodbMemoryServer" in apps/api/package.json
// (8.0.x, matching Docker and Atlas). The binary is downloaded once and cached.
import { MongoMemoryReplSet } from 'mongodb-memory-server';

export async function startMongoReplicaSet(): Promise<MongoMemoryReplSet> {
  return MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
}

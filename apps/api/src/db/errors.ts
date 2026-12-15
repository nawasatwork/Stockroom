import { mongo } from 'mongoose';

/** A unique index refused the write: the same thing was already there. */
export function isDuplicateKey(error: unknown): boolean {
  return error instanceof mongo.MongoServerError && error.code === 11000;
}

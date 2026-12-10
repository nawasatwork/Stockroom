// Runs once, before any test file starts.
//
// Each test file that needs MongoDB starts its own in-memory replica set, and test files
// run in parallel. On a cold cache (a fresh CI runner) every file would try to download
// the MongoDB binary at the same moment and trip over each other's lock file
// ("Cannot unlock file .../8.0.38.lock"). Downloading it here first, alone, means the
// files only ever find it already in place.
import { MongoBinary } from 'mongodb-memory-server';

export default async function setup(): Promise<void> {
  await MongoBinary.getPath();
}

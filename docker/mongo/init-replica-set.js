// Turns the single MongoDB server into a one-member replica set, so transactions work
// (ADR 0003). Run by the `mongo-init` service in docker-compose.yml via mongosh.
//
// Idempotent: safe to run on every `docker compose up`. If the replica set already
// exists (data is kept in a volume between runs), it does nothing.

const REPLICA_SET = 'rs0';

// The member's address is what MongoDB tells drivers to connect to ("discovery").
// `localhost:27017` works from your machine because docker-compose.yml publishes
// port 27017 to localhost, and inside the mongo container localhost is the server itself.
const MEMBER_HOST = 'localhost:27017';

try {
  const status = rs.status();
  print(`Replica set "${status.set}" already initialised.`);
} catch (error) {
  // Any error other than "not initialised yet" is a real problem: fail loudly.
  if (error.codeName !== 'NotYetInitialized') throw error;
  rs.initiate({ _id: REPLICA_SET, members: [{ _id: 0, host: MEMBER_HOST }] });
  print(`Replica set "${REPLICA_SET}" initiated.`);
}

// A new replica set holds an election before it accepts writes. Wait for it to finish,
// so that when this script exits successfully the database is ready to use.
const deadline = Date.now() + 30_000;
while (!db.hello().isWritablePrimary) {
  if (Date.now() > deadline) throw new Error('Timed out waiting for this node to become PRIMARY');
  sleep(500);
}
print('Node is PRIMARY. MongoDB is ready.');

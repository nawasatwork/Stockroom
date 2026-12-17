// Runs the load test (load/README.md): `pnpm load` or `pnpm load shop`.
//
// 1. Starts the API on port 3200 with its own database (stockroom-load) and Redis database
//    (2), so neither `pnpm dev` nor the browser tests are touched.
// 2. Fills that database with the demo shop, a product with 5 left and an API key.
// 3. Runs each scenario in k6, in Docker, and keeps k6's summary in load/results/.
// 4. Stops the API, also when something failed.
//
// Needs `pnpm infra:up` first. Every secret is made new for the run and never printed.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const K6_IMAGE = 'grafana/k6:2.4.0';
const PORT = 3200;
const SCENARIOS = ['shop', 'last-items', 'api'];

const here = dirname(fileURLToPath(import.meta.url));
const apiDir = resolve(here, '../apps/api');
const runDir = join(here, '.run');
const resultsDir = join(here, 'results');
mkdirSync(runDir, { recursive: true });
mkdirSync(resultsDir, { recursive: true });

const chosen = process.argv.slice(2);
const unknown = chosen.filter((name) => !SCENARIOS.includes(name));
if (unknown.length > 0) {
  console.error(`Unknown scenario: ${unknown.join(', ')}. Choose from ${SCENARIOS.join(', ')}.`);
  process.exit(1);
}
const scenarios = chosen.length > 0 ? chosen : SCENARIOS;

const env = {
  ...process.env,
  NODE_ENV: 'development',
  PORT: String(PORT),
  // Logging every request would measure the console, not the API.
  LOG_LEVEL: 'warn',
  MONGODB_URI: 'mongodb://localhost:27017/stockroom-load?replicaSet=rs0',
  REDIS_URL: 'redis://localhost:6379/2',
  APP_ORIGIN: 'http://localhost:5175',
  // k6 runs in Docker, so its requests don't come from this machine's loopback address,
  // and each virtual user sends its own made-up address. Trusting X-Forwarded-For from
  // anyone is what Vercel's setting does (its proxy overwrites the header). Here it is
  // safe only because this API runs for the length of the test, on a made-up database.
  TRUST_PROXY: 'vercel',
  ACCESS_TOKEN_SECRET: randomBytes(32).toString('base64url'),
  DATA_ENCRYPTION_KEY: randomBytes(32).toString('base64url'),
  MAIL_TRANSPORT: 'mailpit',
  // As in production: checkout opens the simulated payment page (ADR 0019).
  PAYMENTS_PROVIDER: 'simulated',
};

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', env, ...options });
  return result.status ?? 1;
}

async function waitForHealth(url, timeoutMs = 30_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((done) => setTimeout(done, 250));
  }
  throw new Error(`The API did not answer at ${url} within ${String(timeoutMs / 1000)} s.`);
}

let failed = false;
let api = null;
try {
  // Data first: the scenarios read the shop's slug and ids from .run/setup.json.
  if (run('node', ['scripts/load-setup.ts', join(runDir, 'setup.json')], { cwd: apiDir }) !== 0) {
    throw new Error('Setting up the load test data failed.');
  }

  api = spawn('node', [process.env.API_ENTRY ?? 'src/server.ts'], {
    cwd: apiDir,
    env,
    stdio: 'inherit',
  });
  await waitForHealth(`http://localhost:${String(PORT)}/api/health`);

  for (const name of scenarios) {
    console.log(`\n=== ${name} ===`);
    const status = run('docker', [
      'run',
      '--rm',
      '--add-host=host.docker.internal:host-gateway',
      '-v',
      `${here}:/load`,
      '-e',
      `BASE_URL=http://host.docker.internal:${String(PORT)}`,
      '-e',
      `ONLY=${process.env.ONLY ?? ''}`,
      K6_IMAGE,
      'run',
      '--quiet',
      `--summary-export=/load/results/${name}.json`,
      `/load/scenarios/${name}.js`,
    ]);
    // k6 exits with 99 when a threshold failed: note it, run the rest.
    if (status !== 0) {
      failed = true;
      console.error(`${name}: k6 exited with ${String(status)} (99 means a threshold failed).`);
    }
  }
} catch (error) {
  failed = true;
  console.error(error instanceof Error ? error.message : error);
} finally {
  api?.kill('SIGTERM');
}
process.exit(failed ? 1 : 0);

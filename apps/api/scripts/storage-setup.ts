// Sets up the image bucket (ADR 0018): its CORS rules, and locally the bucket itself.
// Configuration as code: the same script for RustFS and Backblaze B2, safe to run again.
//
//   --origins <a,b>    the dashboard origins allowed to upload and read in the browser
//   --create-bucket    create the bucket if it is missing (RustFS; on B2, use its web UI)
//
// Reads S3_ENDPOINT, S3_REGION, S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY.
//
// Locally:     pnpm storage:setup                  (apps/api/.env, RustFS from docker compose)
// Production:  pnpm --filter @stockroom/api storage:setup:production
//              (apps/api/.env.storage-admin.local, git-ignored: B2 doesn't let a key limited
//              to one bucket change CORS, so this one-off uses a separate key; docs/DEPLOYMENT.md)
//
// Nothing secret is printed.
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { s3EndpointSchema } from '../src/config/env.ts';
import { ensureBucket, putBucketCors } from '../src/lib/storage.ts';

const { values } = parseArgs({
  options: {
    origins: { type: 'string' },
    'create-bucket': { type: 'boolean', default: false },
  },
});

const origins = (values.origins ?? '')
  .split(',')
  .map((origin) => origin.trim())
  .filter((origin) => origin !== '');
const badOrigin = origins.find((origin) => !/^https?:\/\/[^/]+$/.test(origin));
if (origins.length === 0 || badOrigin !== undefined) {
  console.error(
    badOrigin === undefined
      ? 'Give the dashboard origins: --origins https://example.com,http://localhost:5173'
      : `Not an origin (scheme://host[:port], no path): ${badOrigin}`,
  );
  process.exit(1);
}

const env = z
  .object({
    S3_ENDPOINT: s3EndpointSchema,
    S3_REGION: z.string().min(1),
    S3_BUCKET: z.string().min(3),
    S3_ACCESS_KEY_ID: z.string().min(1),
    S3_SECRET_ACCESS_KEY: z.string().min(1),
  })
  .safeParse(process.env);
if (!env.success) {
  // Only the variable names and rules, never the values.
  for (const issue of env.error.issues) console.error(`${issue.path.join('.')}: ${issue.message}`);
  process.exit(1);
}

const config = {
  endpoint: env.data.S3_ENDPOINT,
  region: env.data.S3_REGION,
  bucket: env.data.S3_BUCKET,
  accessKeyId: env.data.S3_ACCESS_KEY_ID,
  secretAccessKey: env.data.S3_SECRET_ACCESS_KEY,
};
console.log(`Bucket "${config.bucket}" at ${new URL(config.endpoint).host}`);

if (values['create-bucket']) {
  console.log(`  bucket: ${await ensureBucket(config)}`);
}
await putBucketCors(config, origins);
console.log(`  CORS: GET, HEAD and PUT allowed from ${origins.join(', ')}`);

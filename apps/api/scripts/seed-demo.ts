// Creates or resets the demo shop (src/demo/seed-demo.ts). Needs only two variables:
//
//   MONGODB_URI     the database to write to
//   DEMO_PASSWORD   the password for all three demo accounts (12+ characters)
//
// Locally: `pnpm --filter api seed:demo` reads apps/api/.env.
// Production: put both in apps/api/.env.production.local (git-ignored), then
// `pnpm --filter api seed:demo:production`. See docs/DEPLOYMENT.md.
//
// Nothing secret is printed: not the password, not the database credentials.
import { newPasswordSchema } from '@stockroom/shared';
import { z } from 'zod';
import { connectMongo, disconnectMongo } from '../src/db/mongo.ts';
import { DEMO_ORG_NAME, seedDemo } from '../src/demo/seed-demo.ts';
import { createLogger } from '../src/lib/logger.ts';

const config = z
  .object({
    MONGODB_URI: z.string().regex(/^mongodb(\+srv)?:\/\//, 'Must be a mongodb:// URI'),
    DEMO_PASSWORD: newPasswordSchema,
  })
  .safeParse(process.env);

if (!config.success) {
  // Only the variable names and rules, never the values.
  for (const issue of config.error.issues) {
    console.error(`${issue.path.join('.')}: ${issue.message}`);
  }
  process.exit(1);
}

const { MONGODB_URI, DEMO_PASSWORD } = config.data;
const target = new URL(MONGODB_URI);
console.log(`Seeding "${DEMO_ORG_NAME}" into ${target.hostname}${target.pathname}`);

await connectMongo(MONGODB_URI, createLogger({ level: 'error', pretty: false }));
try {
  const demo = await seedDemo(DEMO_PASSWORD);
  console.log(`Done. Organisation ${demo.orgId}, everyone signed out.`);
  console.log(
    `Shop: /shop/${demo.slug}, with ${String(demo.products)} products and ${String(demo.orders)} orders.`,
  );
  console.log('Visitors: the "Look around the demo" button. Private accounts:');
  for (const { email, role } of demo.accounts) console.log(`  ${role.padEnd(5)}  ${email}`);
  console.log(`Pending invite: ${demo.pendingInvite}. Password: the DEMO_PASSWORD you set.`);
} finally {
  await disconnectMongo();
}

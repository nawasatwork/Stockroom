// Prepares the database for the load test (load/README.md). Run by load/run.mjs, never by
// hand against a real database: it rebuilds the demo shop in whatever MONGODB_URI names.
//
//   MONGODB_URI   the load test's own local database
//   argv[2]       where to write what the scenarios need (git-ignored; holds an API key
//                 that only works on this local database)
//
// It makes the demo shop with its sample data, one more product with only five on hand
// (the "last items" scenario), and an API key with every permission.
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { API_SCOPES } from '@stockroom/shared';
import { Types } from 'mongoose';
import { connectMongo, disconnectMongo } from '../src/db/mongo.ts';
import { DEMO_PEOPLE } from '../src/demo/demo.ts';
import { seedDemo } from '../src/demo/seed-demo.ts';
import { createLogger } from '../src/lib/logger.ts';
import { withTenant } from '../src/lib/tenant-context.ts';
import { createApiKey } from '../src/modules/api-keys/api-keys.service.ts';
import { createProduct } from '../src/modules/catalogue/catalogue.service.ts';
import { ProductModel } from '../src/modules/catalogue/product.model.ts';
import { VariantModel } from '../src/modules/catalogue/variant.model.ts';
import { UserModel } from '../src/modules/users/user.model.ts';

/** How many of the "last items" product exist: the race scenario expects this many sales. */
export const LAST_ITEMS = 5;

const uri = process.env.MONGODB_URI;
const out = process.argv[2];
if (uri === undefined || !/^mongodb:\/\/(localhost|127\.0\.0\.1)[:/]/.test(uri)) {
  console.error('MONGODB_URI must name a local database (mongodb://localhost...).');
  process.exit(1);
}
if (out === undefined) {
  console.error('Usage: node scripts/load-setup.ts <output.json>');
  process.exit(1);
}

await connectMongo(uri, createLogger({ level: 'error', pretty: false }));
try {
  const demo = await seedDemo(randomBytes(18).toString('base64url'));
  const orgId = new Types.ObjectId(demo.orgId);
  const owner = await UserModel.findOne({ email: DEMO_PEOPLE[0].email });
  if (owner === null) throw new Error('The demo owner is missing');
  const actor = { orgId, userId: owner.id };

  const { lastItemsVariantId, apiKey, variantIds } = await withTenant(orgId, async () => {
    const product = await createProduct(actor, {
      name: 'Last-batch teapot',
      description: 'Only a few left: the load test races for them.',
      status: 'active',
      variant: { sku: 'LOAD-TEAPOT', priceMinor: 4200, onHand: LAST_ITEMS },
    });
    const { secret } = await createApiKey(actor, {
      name: 'Load test',
      scopes: [...API_SCOPES],
      expiresInDays: 30,
    });
    const active = await ProductModel.find({ orgId, status: 'active' }).select({ _id: 1 });
    const variants = await VariantModel.find({
      orgId,
      productId: { $in: active.map((p) => p._id) },
      sku: { $ne: 'LOAD-TEAPOT' },
      archivedAt: null,
      // Enough for the API scenario's orders; some sample products are sold out on purpose.
      $expr: { $gte: [{ $subtract: ['$onHand', '$reserved'] }, 10] },
    }).select({ _id: 1 });
    return {
      lastItemsVariantId: product.variants[0]?.id ?? '',
      apiKey: secret,
      variantIds: variants.map((v) => v.id),
    };
  });

  await writeFile(
    out,
    JSON.stringify({
      slug: demo.slug,
      lastItemsVariantId,
      lastItems: LAST_ITEMS,
      apiKey,
      variantIds,
    }),
  );
  console.log(`Load test shop ready: /shop/${demo.slug}, ${String(demo.products + 1)} products.`);
} finally {
  await disconnectMongo();
}

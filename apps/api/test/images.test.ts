// Product images over HTTP (ADR 0018): presigned uploads, the checks before a file becomes
// an image, removal, order, limits, the sweep, roles and tenant isolation. Storage is the
// in-memory stand-in; storage.test.ts checks the real client against RustFS.
import {
  imageUploadResponseSchema,
  MAX_IMAGES_PER_PRODUCT,
  productSchema,
  SHOP_STORAGE_BYTES,
  type Product,
} from '@stockroom/shared';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { connectMongo, disconnectMongo } from '../src/db/mongo.ts';
import { settleBackgroundTasks } from '../src/lib/background.ts';
import { unscoped, withTenant } from '../src/lib/tenant-context.ts';
import { AuditEventModel } from '../src/modules/audit/audit.model.ts';
import { SessionModel } from '../src/modules/auth/session.model.ts';
import { sweepStoredObjects } from '../src/modules/catalogue/images.service.ts';
import { ProductModel } from '../src/modules/catalogue/product.model.ts';
import { StockMovementModel } from '../src/modules/catalogue/stock-movement.model.ts';
import { StoredObjectModel } from '../src/modules/catalogue/stored-object.model.ts';
import { VariantModel } from '../src/modules/catalogue/variant.model.ts';
import { MembershipModel } from '../src/modules/orgs/membership.model.ts';
import { OrganisationModel } from '../src/modules/orgs/organisation.model.ts';
import { UserModel } from '../src/modules/users/user.model.ts';
import { testAppConfig } from './helpers/app-config.ts';
import { captureLogger } from './helpers/capture-logger.ts';
import { createMemoryStorage, SAMPLE_IMAGES } from './helpers/memory-storage.ts';
import { startMongoReplicaSet } from './helpers/mongo.ts';
import { codeOf, orgFixtures, type TestUser } from './helpers/org-fixtures.ts';
import { describeTenantScopedModel, type ScopedModel } from './helpers/tenant-scoped-suite.ts';

const storage = createMemoryStorage();
const app = createApp({
  ...testAppConfig,
  storage,
  logger: captureLogger().logger,
  readinessChecks: [],
});
const { user, api, createOrg, addMember } = orgFixtures(app);

let replSet: MongoMemoryReplSet;

beforeAll(async () => {
  replSet = await startMongoReplicaSet();
  await connectMongo(replSet.getUri('stockroom_images_test'), captureLogger().logger);
  for (const m of [UserModel, SessionModel, OrganisationModel, MembershipModel]) {
    await m.syncIndexes();
  }
  for (const m of [ProductModel, VariantModel, StockMovementModel, StoredObjectModel]) {
    await m.syncIndexes();
  }
});

afterAll(async () => {
  await disconnectMongo();
  await replSet.stop();
});

beforeEach(async () => {
  await settleBackgroundTasks();
  storage.objects.clear();
  storage.setDown(false);
  await UserModel.deleteMany({});
  await SessionModel.deleteMany({});
  await OrganisationModel.deleteMany({});
  await MembershipModel.deleteMany({});
  await AuditEventModel.deleteMany({});
  await unscoped('test clean-up across shops', async () => {
    await ProductModel.deleteMany({});
    await VariantModel.deleteMany({});
    await StockMovementModel.deleteMany({});
    await StoredObjectModel.deleteMany({});
  });
});

describeTenantScopedModel(StoredObjectModel as unknown as ScopedModel, () => ({
  productId: new Types.ObjectId(),
  kind: 'upload',
  key: `orgs/x/products/y/${new Types.ObjectId().toString()}`,
  contentType: 'image/png',
  size: 10,
  expiresAt: new Date(),
  deleteAfter: new Date(),
}));

interface Shop {
  owner: TestUser;
  orgId: string;
  product: Product;
}

async function shop(name = 'Alice'): Promise<Shop> {
  const owner = await user(name);
  const orgId = await createOrg(owner, `${name}'s shop`);
  const res = await api(owner, 'post', `/orgs/${orgId}/products`)
    .send({ name: 'Mug', variant: { sku: 'MUG', priceMinor: 500 } })
    .expect(201);
  return { owner, orgId, product: productSchema.parse(res.body) };
}

const base = (s: Shop) => `/orgs/${s.orgId}/products/${s.product.id}`;

type Sample = keyof typeof SAMPLE_IMAGES;
const TYPES: Record<Sample, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  fake: 'image/png',
};

/** Steps 1 and 2: ask for an upload URL and PUT the file, as the dashboard does. */
async function upload(s: Shop, sample: Sample = 'png', who: TestUser = s.owner) {
  const bytes = SAMPLE_IMAGES[sample];
  const res = await api(who, 'post', `${base(s)}/image-uploads`)
    .send({ contentType: TYPES[sample], size: bytes.length })
    .expect(201);
  const granted = imageUploadResponseSchema.parse(res.body);
  expect(storage.upload(granted.url, bytes, TYPES[sample])).toBe(200);
  return granted;
}

/** All three steps. */
async function addImage(s: Shop, sample: Sample = 'png'): Promise<Product> {
  const { uploadId } = await upload(s, sample);
  const res = await api(s.owner, 'post', `${base(s)}/images`)
    .send({ uploadId })
    .expect(201);
  return productSchema.parse(res.body);
}

describe('adding images', () => {
  it('uploads JPEG, PNG and WebP straight to storage and shows them with signed URLs', async () => {
    const s = await shop();
    await addImage(s, 'jpeg');
    await addImage(s, 'png');
    const product = await addImage(s, 'webp');

    expect(product.images.map((i) => i.contentType)).toEqual([
      'image/jpeg',
      'image/png',
      'image/webp',
    ]);
    const [first] = product.images;
    // The key is the shop's, the product's and random; the URL is signed for today.
    expect(first?.url).toMatch(
      new RegExp(`/orgs/${s.orgId}/products/${s.product.id}/[A-Za-z0-9_-]{22}\\?day=\\d{4}-`),
    );
    // Nothing is left pending.
    const pending = await withTenant(new Types.ObjectId(s.orgId), () =>
      StoredObjectModel.countDocuments({ orgId: new Types.ObjectId(s.orgId) }),
    );
    expect(pending).toBe(0);
    // The list shows them too, and the audit log has each one.
    const list = await api(s.owner, 'get', `/orgs/${s.orgId}/products`).expect(200);
    expect((list.body as { products: Product[] }).products[0]?.images).toHaveLength(3);
    expect(await AuditEventModel.countDocuments({ action: 'product.image_added' })).toBe(3);
  });

  it('signs the type and size into the upload URL, so storage refuses anything else', async () => {
    const s = await shop();
    const res = await api(s.owner, 'post', `${base(s)}/image-uploads`)
      .send({ contentType: 'image/png', size: SAMPLE_IMAGES.png.length })
      .expect(201);
    const { url } = imageUploadResponseSchema.parse(res.body);
    expect(storage.upload(url, SAMPLE_IMAGES.png, 'text/html')).toBe(403);
    expect(storage.upload(url, new Uint8Array(500), 'image/png')).toBe(403);
  });

  it('refuses other types (SVG can carry scripts), empty files and files over 2 MB', async () => {
    const s = await shop();
    for (const body of [
      { contentType: 'image/svg+xml', size: 100 },
      { contentType: 'text/html', size: 100 },
      { contentType: 'image/png', size: 0 },
      { contentType: 'image/png', size: 2 * 1024 * 1024 + 1 },
    ]) {
      const res = await api(s.owner, 'post', `${base(s)}/image-uploads`).send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  it('checks the stored file before it becomes an image', async () => {
    const s = await shop();
    const add = (uploadId: string) => api(s.owner, 'post', `${base(s)}/images`).send({ uploadId });

    // Never uploaded.
    const granted = imageUploadResponseSchema.parse(
      (
        await api(s.owner, 'post', `${base(s)}/image-uploads`)
          .send({ contentType: 'image/png', size: SAMPLE_IMAGES.png.length })
          .expect(201)
      ).body,
    );
    const missing = await add(granted.uploadId);
    expect(missing.status).toBe(422);
    expect(codeOf(missing)).toBe('UPLOAD_INVALID');

    // An HTML file renamed to .png: right type and size, wrong first bytes.
    const fake = await upload(s, 'fake');
    const renamed = await add(fake.uploadId);
    expect(codeOf(renamed)).toBe('UPLOAD_INVALID');
    expect((renamed.body as { detail: string }).detail).toBe('The file is not a real PNG image.');

    // A file swapped after the upload (bypassing the signed URL) with another size.
    const swapped = await upload(s, 'png');
    const key = new URL(swapped.url).pathname.replace('/bucket/', '');
    storage.put(key, new Uint8Array(3), 'image/png');
    expect(codeOf(await add(swapped.uploadId))).toBe('UPLOAD_INVALID');

    // Refused files are deleted after the response, not kept.
    await settleBackgroundTasks();
    expect([...storage.objects.keys()]).not.toContain(key);
    expect(storage.objects.size).toBe(0);
    expect((await api(s.owner, 'get', base(s)).expect(200)).body).toMatchObject({ images: [] });
  });

  it('uses each upload once, and only before it expires', async () => {
    const s = await shop();
    const first = await upload(s);
    await api(s.owner, 'post', `${base(s)}/images`)
      .send({ uploadId: first.uploadId })
      .expect(201);
    const again = await api(s.owner, 'post', `${base(s)}/images`).send({
      uploadId: first.uploadId,
    });
    expect(codeOf(again)).toBe('UPLOAD_INVALID');

    const late = await upload(s);
    await withTenant(new Types.ObjectId(s.orgId), () =>
      StoredObjectModel.updateOne(
        { orgId: new Types.ObjectId(s.orgId), _id: new Types.ObjectId(late.uploadId) },
        { $set: { expiresAt: new Date(Date.now() - 1000) } },
      ),
    );
    const expired = await api(s.owner, 'post', `${base(s)}/images`).send({
      uploadId: late.uploadId,
    });
    expect(codeOf(expired)).toBe('UPLOAD_INVALID');
  });

  it('allows 8 images per product, counting uploads still in progress', async () => {
    const s = await shop();
    for (let i = 0; i < MAX_IMAGES_PER_PRODUCT - 2; i += 1) await addImage(s);
    // Two more started but not finished: the product is full.
    const a = await upload(s);
    const b = await upload(s);
    const ninth = await api(s.owner, 'post', `${base(s)}/image-uploads`).send({
      contentType: 'image/png',
      size: 10,
    });
    expect(ninth.status).toBe(409);
    expect(codeOf(ninth)).toBe('IMAGE_LIMIT');
    for (const { uploadId } of [a, b]) {
      await api(s.owner, 'post', `${base(s)}/images`)
        .send({ uploadId })
        .expect(201);
    }
  });

  it('caps the storage a shop can use', async () => {
    const s = await shop();
    const product = await addImage(s);
    // Pretend the shop's one image is nearly 50 MB.
    await withTenant(new Types.ObjectId(s.orgId), () =>
      ProductModel.updateOne(
        { orgId: new Types.ObjectId(s.orgId), _id: new Types.ObjectId(product.id) },
        { $set: { 'images.0.size': SHOP_STORAGE_BYTES - 100 } },
      ),
    );
    const res = await api(s.owner, 'post', `${base(s)}/image-uploads`).send({
      contentType: 'image/png',
      size: 101,
    });
    expect(codeOf(res)).toBe('IMAGE_LIMIT');
    await api(s.owner, 'post', `${base(s)}/image-uploads`)
      .send({ contentType: 'image/png', size: 100 })
      .expect(201);
  });
});

describe('removing and ordering images', () => {
  it('removes an image at once and deletes its file after the response', async () => {
    const s = await shop();
    await addImage(s, 'png');
    const product = await addImage(s, 'jpeg');
    const [first, second] = product.images;
    if (first === undefined || second === undefined) throw new Error('Expected two images');

    const res = await api(s.owner, 'delete', `${base(s)}/images/${first.id}`).expect(200);
    expect(productSchema.parse(res.body).images.map((i) => i.id)).toEqual([second.id]);
    await settleBackgroundTasks();
    expect(storage.objects.size).toBe(1);
    expect(await AuditEventModel.countDocuments({ action: 'product.image_removed' })).toBe(1);

    await api(s.owner, 'delete', `${base(s)}/images/${first.id}`).expect(404);
  });

  it('keeps a removed file due for the sweep when storage is down', async () => {
    const s = await shop();
    const product = await addImage(s);
    const image = product.images[0];
    if (image === undefined) throw new Error('Expected an image');

    storage.setDown(true);
    await api(s.owner, 'delete', `${base(s)}/images/${image.id}`).expect(200);
    await settleBackgroundTasks();
    expect(storage.objects.size).toBe(1);

    expect(await sweepStoredObjects(storage)).toEqual({ deleted: 0, failed: 1 });
    storage.setDown(false);
    expect(await sweepStoredObjects(storage)).toEqual({ deleted: 1, failed: 0 });
    expect(storage.objects.size).toBe(0);
  });

  it('reorders images, but only with every image named once', async () => {
    const s = await shop();
    await addImage(s, 'png');
    await addImage(s, 'jpeg');
    const product = await addImage(s, 'webp');
    const ids = product.images.map((i) => i.id);
    const order = `${base(s)}/images/order`;

    const res = await api(s.owner, 'put', order)
      .send({ imageIds: [ids[2], ids[0], ids[1]] })
      .expect(200);
    expect(productSchema.parse(res.body).images.map((i) => i.contentType)).toEqual([
      'image/webp',
      'image/png',
      'image/jpeg',
    ]);
    for (const imageIds of [
      [ids[0], ids[1]],
      [ids[0], ids[0], ids[1]],
      [ids[0], ids[1], new Types.ObjectId().toString()],
    ]) {
      const bad = await api(s.owner, 'put', order).send({ imageIds });
      expect(bad.status).toBe(400);
    }
  });
});

describe('the sweep', () => {
  it('deletes unfinished uploads once they are well past expiry, and nothing else', async () => {
    const s = await shop();
    await addImage(s);
    const abandoned = await upload(s);
    expect(storage.objects.size).toBe(2);

    // Not yet: the upload could still be completed.
    expect(await sweepStoredObjects(storage)).toEqual({ deleted: 0, failed: 0 });
    // Two hours later: the abandoned upload goes; the product's image stays.
    expect(await sweepStoredObjects(storage, new Date(Date.now() + 2 * 3_600_000))).toEqual({
      deleted: 1,
      failed: 0,
    });
    expect(storage.objects.size).toBe(1);
    const late = await api(s.owner, 'post', `${base(s)}/images`).send({
      uploadId: abandoned.uploadId,
    });
    expect(codeOf(late)).toBe('UPLOAD_INVALID');
  });
});

describe('who may change images', () => {
  it('lets owners and admins manage images; staff only see them', async () => {
    const s = await shop();
    const adam = await user('Adam');
    const sam = await user('Sam');
    await addMember(s.orgId, adam, 'admin');
    await addMember(s.orgId, sam, 'staff');
    await upload(s, 'png', adam);
    const res = await api(sam, 'post', `${base(s)}/image-uploads`).send({
      contentType: 'image/png',
      size: 10,
    });
    expect(codeOf(res)).toBe('FORBIDDEN');
  });

  it("never lets one shop use or touch another shop's uploads and images", async () => {
    const alice = await shop('Alice');
    const bob = await shop('Bob');
    const image = (await addImage(alice)).images[0];
    const pending = await upload(alice);
    if (image === undefined) throw new Error('Expected an image');

    // Alice's upload added to Bob's product.
    const stolen = await api(bob.owner, 'post', `${base(bob)}/images`).send({
      uploadId: pending.uploadId,
    });
    expect(codeOf(stolen)).toBe('UPLOAD_INVALID');
    // Alice's image removed through Bob's product, or through her URL.
    await api(bob.owner, 'delete', `${base(bob)}/images/${image.id}`).expect(404);
    await api(bob.owner, 'delete', `${base(alice)}/images/${image.id}`).expect(404);
    await api(bob.owner, 'post', `${base(alice)}/image-uploads`)
      .send({ contentType: 'image/png', size: 10 })
      .expect(404);

    const still = productSchema.parse(
      (await api(alice.owner, 'get', base(alice)).expect(200)).body,
    );
    expect(still.images.map((i) => i.id)).toEqual([image.id]);
  });
});

describe('without working storage', () => {
  it('answers 503 when storage is down, and keeps nothing half-done', async () => {
    const s = await shop();
    const granted = await upload(s);
    storage.setDown(true);
    const res = await api(s.owner, 'post', `${base(s)}/images`).send({
      uploadId: granted.uploadId,
    });
    expect(res.status).toBe(503);
    expect(codeOf(res)).toBe('SERVICE_UNAVAILABLE');
    storage.setDown(false);
    // The upload is still there to finish once storage is back.
    await api(s.owner, 'post', `${base(s)}/images`)
      .send({ uploadId: granted.uploadId })
      .expect(201);
  });

  it('answers 503 to uploads when storage is not configured; the rest works', async () => {
    const plain = createApp({
      ...testAppConfig,
      logger: captureLogger().logger,
      readinessChecks: [],
    });
    const fixtures = orgFixtures(plain);
    const owner = await fixtures.user('Nora');
    const orgId = await fixtures.createOrg(owner, 'No storage');
    const created = await fixtures
      .api(owner, 'post', `/orgs/${orgId}/products`)
      .send({ name: 'Mug', variant: { sku: 'MUG', priceMinor: 500 } })
      .expect(201);
    const product = productSchema.parse(created.body);
    const res = await fixtures
      .api(owner, 'post', `/orgs/${orgId}/products/${product.id}/image-uploads`)
      .send({ contentType: 'image/png', size: 10 });
    expect(res.status).toBe(503);
    expect(codeOf(res)).toBe('SERVICE_UNAVAILABLE');
  });
});

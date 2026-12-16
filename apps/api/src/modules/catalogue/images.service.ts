// Product images (ADR 0018). The browser uploads straight to storage with a presigned URL;
// the API decides who may upload what, checks the stored file before it becomes an image,
// and makes sure every object in the bucket is either an image or due to be deleted.
import { randomBytes } from 'node:crypto';
import {
  ErrorCode,
  MAX_IMAGES_PER_PRODUCT,
  SHOP_STORAGE_BYTES,
  type ImageUploadRequest,
  type ImageUploadResponse,
  type Product,
} from '@stockroom/shared';
import { Types } from 'mongoose';
import { runAfterResponse } from '../../lib/background.ts';
import { AppError, notFoundError, serviceUnavailableError } from '../../lib/errors.ts';
import {
  SNIFF_BYTES,
  sniffImageType,
  StorageError,
  type ObjectStorage,
} from '../../lib/storage.ts';
import { unscoped } from '../../lib/tenant-context.ts';
import { AuditAction } from '../audit/audit.model.ts';
import { actorIds } from '../audit/actor.ts';
import { audit } from '../audit/audit.service.ts';
import { inTransaction } from '../orgs/orgs.service.ts';
import { findProduct, getProduct, objectId, type Actor } from './catalogue.service.ts';
import { ProductModel } from './product.model.ts';
import { StoredObjectModel, type StoredObjectDocument } from './stored-object.model.ts';

/** How long the browser has to start the PUT. */
export const UPLOAD_URL_SECONDS = 5 * 60;
/** How long after asking the upload can be added to the product. */
export const COMPLETE_WITHIN_MS = 15 * 60_000;
/** Extra wait before the sweep may delete an unfinished upload, so the two never race. */
const SWEEP_MARGIN_MS = 60 * 60_000;

/** Step 1: permission to upload one image, as a presigned PUT URL. */
export async function requestImageUpload(
  actor: Actor,
  storage: ObjectStorage | null,
  productId: string,
  { contentType, size }: ImageUploadRequest,
): Promise<ImageUploadResponse> {
  const store = requireStorage(storage);
  const product = await findProduct(actor.orgId, productId);
  const now = new Date();

  // Unfinished uploads count too, so eight at once can't add up to more than eight.
  const pending = await StoredObjectModel.find({
    orgId: actor.orgId,
    productId: product._id,
    kind: 'upload',
    expiresAt: { $gt: now },
  });
  if (product.images.length + pending.length >= MAX_IMAGES_PER_PRODUCT) {
    throw new AppError(409, ErrorCode.IMAGE_LIMIT, 'Too many images', {
      detail: `A product can have ${String(MAX_IMAGES_PER_PRODUCT)} images. Remove one first.`,
    });
  }
  if ((await storageUsed(actor.orgId, now)) + size > SHOP_STORAGE_BYTES) {
    throw new AppError(409, ErrorCode.IMAGE_LIMIT, 'Storage full', {
      detail: `The shop's images can use ${String(SHOP_STORAGE_BYTES / 1024 / 1024)} MB in all. Remove some first.`,
    });
  }

  const key = `orgs/${actor.orgId.toString()}/products/${product._id.toString()}/${randomBytes(16).toString('base64url')}`;
  const expiresAt = new Date(now.getTime() + COMPLETE_WITHIN_MS);
  const upload = await StoredObjectModel.create({
    productId: product._id,
    kind: 'upload',
    key,
    contentType,
    size,
    expiresAt,
    deleteAfter: new Date(expiresAt.getTime() + SWEEP_MARGIN_MS),
  });
  const url = await reachStorage(() =>
    store.presignUpload(key, { contentType, size }, UPLOAD_URL_SECONDS),
  );
  return {
    uploadId: upload._id.toString(),
    url,
    contentType,
    expiresAt: new Date(now.getTime() + UPLOAD_URL_SECONDS * 1000).toISOString(),
  };
}

/**
 * Step 3, after the browser's PUT: checks the stored file (it exists, its size and type
 * are the ones signed, its first bytes are really that kind of image) and adds it.
 */
export async function addImage(
  actor: Actor,
  storage: ObjectStorage | null,
  productId: string,
  uploadId: string,
): Promise<Product> {
  const store = requireStorage(storage);
  const product = await findProduct(actor.orgId, productId);
  const upload = await StoredObjectModel.findOne({
    orgId: actor.orgId,
    _id: objectId(uploadId, 'No such upload.'),
    productId: product._id,
    kind: 'upload',
  });
  if (upload === null || upload.expiresAt <= new Date()) {
    throw invalidUpload('This upload has expired or does not exist. Upload the image again.');
  }

  const stored = await reachStorage(() => store.head(upload.key));
  if (stored === null) throw invalidUpload('The file has not been uploaded yet.');
  if (stored.size !== upload.size || stored.contentType !== upload.contentType) {
    await discard(store, upload);
    throw invalidUpload('The uploaded file is not the one announced. Upload the image again.');
  }
  const start = await reachStorage(() => store.readStart(upload.key, SNIFF_BYTES));
  if (start === null || sniffImageType(start) !== upload.contentType) {
    await discard(store, upload);
    throw invalidUpload(
      `The file is not a real ${upload.contentType.slice(6).toUpperCase()} image.`,
    );
  }

  await inTransaction(async (session) => {
    // Claimed once: a second "add" of the same upload finds nothing.
    const claimed = await StoredObjectModel.findOneAndDelete(
      { orgId: actor.orgId, _id: upload._id, kind: 'upload', expiresAt: { $gt: new Date() } },
      { session },
    );
    if (claimed === null) throw invalidUpload('This upload has already been used or has expired.');
    // Conditional on a free slot, so concurrent adds can't pass the limit.
    const added = await ProductModel.findOneAndUpdate(
      {
        orgId: actor.orgId,
        _id: product._id,
        [`images.${String(MAX_IMAGES_PER_PRODUCT - 1)}`]: { $exists: false },
      },
      {
        $push: { images: { key: upload.key, contentType: upload.contentType, size: upload.size } },
      },
      { session },
    );
    if (added === null) {
      throw new AppError(409, ErrorCode.IMAGE_LIMIT, 'Too many images', {
        detail: `A product can have ${String(MAX_IMAGES_PER_PRODUCT)} images. Remove one first.`,
      });
    }
  });
  await audit({
    action: AuditAction.PRODUCT_IMAGE_ADDED,
    orgId: actor.orgId,
    ...actorIds(actor),
    targetType: 'product',
    targetId: product._id.toString(),
    meta: { name: product.name, contentType: upload.contentType, size: upload.size },
  });
  return getProduct(actor.orgId, productId, store);
}

/** Takes the image off the product now; the file is deleted after the response. */
export async function removeImage(
  actor: Actor,
  storage: ObjectStorage | null,
  productId: string,
  imageId: string,
): Promise<Product> {
  const product = await findProduct(actor.orgId, productId);
  const id = objectId(imageId, 'No such image.');
  const record = await inTransaction(async (session) => {
    const before = await ProductModel.findOneAndUpdate(
      { orgId: actor.orgId, _id: product._id, 'images._id': id },
      { $pull: { images: { _id: id } } },
      { session, returnDocument: 'before' },
    );
    const image = before?.images.find((i) => i._id.equals(id));
    if (image === undefined) throw notFoundError('No such image.');
    const now = new Date();
    const [removed] = await StoredObjectModel.create(
      [
        {
          productId: product._id,
          kind: 'removed',
          key: image.key,
          contentType: image.contentType,
          size: image.size,
          expiresAt: now,
          deleteAfter: now,
        },
      ],
      { session },
    );
    if (removed === undefined) throw new Error('Removal was not recorded');
    return removed;
  });
  if (storage !== null) {
    runAfterResponse('delete removed image', () => deleteObject(storage, record));
  }
  await audit({
    action: AuditAction.PRODUCT_IMAGE_REMOVED,
    orgId: actor.orgId,
    ...actorIds(actor),
    targetType: 'product',
    targetId: product._id.toString(),
    meta: { name: product.name },
  });
  return getProduct(actor.orgId, productId, storage);
}

/** Puts the images in the given order; it must name every image of the product once. */
export async function reorderImages(
  actor: Actor,
  storage: ObjectStorage | null,
  productId: string,
  imageIds: readonly string[],
): Promise<Product> {
  const product = await findProduct(actor.orgId, productId);
  const current = product.images.map((i) => i._id.toString());
  const sameSet =
    imageIds.length === current.length &&
    new Set(imageIds).size === imageIds.length &&
    imageIds.every((id) => current.includes(id));
  if (!sameSet) throw notEveryImage();

  const reordered = imageIds.map((id) => product.images.find((i) => i._id.toString() === id));
  // Conditional on the same images, so a concurrent add or remove isn't overwritten.
  const updated = await ProductModel.updateOne(
    {
      orgId: actor.orgId,
      _id: product._id,
      images: { $size: current.length },
      'images._id': { $all: current.map((id) => new Types.ObjectId(id)) },
    },
    { $set: { images: reordered } },
  );
  if (updated.matchedCount === 0) throw notEveryImage();
  return getProduct(actor.orgId, productId, storage);
}

/**
 * Deletes every object that is due: unfinished uploads past their margin, removed images
 * whose deletion after the response failed, and refused files. Runs across all shops, so
 * unscoped; called on a schedule (wired up with the other scheduled work, ADR 0016).
 */
export async function sweepStoredObjects(
  storage: ObjectStorage,
  now = new Date(),
  batch = 100,
): Promise<{ deleted: number; failed: number }> {
  return unscoped('storage sweep across shops', async () => {
    const due = await StoredObjectModel.find({ deleteAfter: { $lte: now } })
      .sort({ deleteAfter: 1 })
      .limit(batch);
    let deleted = 0;
    let failed = 0;
    for (const record of due) {
      try {
        await deleteObject(storage, record);
        deleted += 1;
      } catch {
        failed += 1; // stays due; the next sweep tries again
      }
    }
    return { deleted, failed };
  });
}

// ---------------------------------------------------------------------------------------

/** Bytes of a shop's images plus its unfinished uploads. */
async function storageUsed(orgId: Types.ObjectId, now: Date): Promise<number> {
  const [images] = await ProductModel.aggregate<{ total: number }>([
    { $match: { orgId } },
    { $unwind: '$images' },
    { $group: { _id: null, total: { $sum: '$images.size' } } },
  ]);
  const [uploads] = await StoredObjectModel.aggregate<{ total: number }>([
    { $match: { orgId, kind: 'upload', expiresAt: { $gt: now } } },
    { $group: { _id: null, total: { $sum: '$size' } } },
  ]);
  return (images?.total ?? 0) + (uploads?.total ?? 0);
}

/** A refused file: due for deletion now, and deleted after the response. */
async function discard(storage: ObjectStorage, upload: StoredObjectDocument): Promise<void> {
  const now = new Date();
  await StoredObjectModel.updateOne(
    { orgId: upload.orgId, _id: upload._id, kind: 'upload' },
    { $set: { kind: 'removed', expiresAt: now, deleteAfter: now } },
  );
  runAfterResponse('delete refused upload', () => deleteObject(storage, upload));
}

async function deleteObject(storage: ObjectStorage, record: StoredObjectDocument): Promise<void> {
  await storage.remove(record.key);
  await StoredObjectModel.deleteOne({ orgId: record.orgId, _id: record._id });
}

export function requireStorage(storage: ObjectStorage | null): ObjectStorage {
  if (storage === null) {
    throw serviceUnavailableError('File storage is not configured on this server.');
  }
  return storage;
}

export async function reachStorage<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof StorageError) {
      throw new AppError(503, ErrorCode.SERVICE_UNAVAILABLE, 'Service unavailable', {
        detail: 'File storage could not be reached. Try again in a moment.',
        cause: error,
      });
    }
    throw error;
  }
}

function invalidUpload(detail: string): AppError {
  return new AppError(422, ErrorCode.UPLOAD_INVALID, 'Upload not accepted', { detail });
}

function notEveryImage(): AppError {
  return new AppError(400, ErrorCode.VALIDATION_FAILED, 'Invalid request', {
    detail: 'The new order must list every image of the product once.',
    errors: [{ path: 'imageIds', message: 'Must list every image of the product once' }],
  });
}

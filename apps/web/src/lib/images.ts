// Uploading a product image (ADR 0018), in three steps:
//   1. ask the API for permission: a presigned URL for exactly this type and size;
//   2. PUT the file straight to storage (it never passes through the API);
//   3. ask the API to add it; it checks the stored file first.
import {
  IMAGE_CONTENT_TYPES,
  imageUploadResponseSchema,
  MAX_IMAGE_BYTES,
  productSchema,
  type ImageContentType,
  type Product,
} from '@stockroom/shared';
import { api } from './api.ts';
import { UserFacingError } from './api-error.ts';

/** Why the browser won't even try this file, or null if it may. The API checks again. */
export function checkImageFile(file: { type: string; size: number }): string | null {
  if (!isImageType(file.type)) return 'Choose a JPEG, PNG or WebP image.';
  if (file.size === 0) return 'This file is empty.';
  if (file.size > MAX_IMAGE_BYTES) return 'Images can be 2 MB at most.';
  return null;
}

function isImageType(type: string): type is ImageContentType {
  return (IMAGE_CONTENT_TYPES as readonly string[]).includes(type);
}

/** Thrown when storage refuses the PUT or can't be reached. */
export class UploadFailedError extends UserFacingError {
  constructor() {
    super('The image could not be uploaded. Try again.');
    this.name = 'UploadFailedError';
  }
}

export async function uploadProductImage(
  orgId: string,
  productId: string,
  file: File,
): Promise<Product> {
  const problem = checkImageFile(file);
  if (problem !== null || !isImageType(file.type)) throw new Error(problem ?? 'Not an image');
  const path = `/api/orgs/${orgId}/products/${productId}`;

  const granted = await api('POST', `${path}/image-uploads`, {
    body: { contentType: file.type, size: file.size },
    schema: imageUploadResponseSchema,
  });

  // Cross-origin, with no cookies: the signature in the URL is the permission. The
  // browser sets Content-Length from the file; both it and the type were signed in.
  let stored: Response;
  try {
    stored = await fetch(granted.url, {
      method: 'PUT',
      headers: { 'Content-Type': granted.contentType },
      body: file,
      credentials: 'omit',
    });
  } catch {
    throw new UploadFailedError();
  }
  if (!stored.ok) throw new UploadFailedError();

  return api('POST', `${path}/images`, {
    body: { uploadId: granted.uploadId },
    schema: productSchema,
  });
}

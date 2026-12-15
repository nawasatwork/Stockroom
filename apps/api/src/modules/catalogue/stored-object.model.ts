// Objects in the bucket that are not (or no longer) a product image (ADR 0018):
//   - `upload`: a presigned upload handed out; it becomes an image once the API has checked
//     the stored file, or expires.
//   - `removed`: an image taken off its product; the object is deleted after the response,
//     and by the sweep if that fails.
//   - `import`: an uploaded CSV file (ADR 0026), left to the sweep once it was checked.
// The sweep deletes the object of every record past `deleteAfter`, then the record, so
// nothing in the bucket is ever forgotten. Tenant-scoped (ADR 0012).
import { IMAGE_CONTENT_TYPES } from '@stockroom/shared';
import { model, Schema, type HydratedDocumentFromSchema } from 'mongoose';
import { tenantScoped } from '../../db/tenant-scoped.ts';

const storedObjectSchema = new Schema(
  {
    orgId: { type: Schema.Types.ObjectId, required: true, immutable: true },
    /** Null for an import's file. */
    productId: { type: Schema.Types.ObjectId, default: null },
    kind: { type: String, enum: ['upload', 'removed', 'import'], required: true },
    key: { type: String, required: true },
    contentType: { type: String, enum: [...IMAGE_CONTENT_TYPES, 'text/csv'], required: true },
    size: { type: Number, required: true },
    /** Uploads: completing is refused after this. */
    expiresAt: { type: Date, required: true },
    /** When the sweep may delete the object. Later than expiresAt, so they never race. */
    deleteAfter: { type: Date, required: true },
  },
  { versionKey: false },
);

storedObjectSchema.plugin(tenantScoped);

// Pending uploads of a product (image count) and of a shop (storage cap).
storedObjectSchema.index({ orgId: 1, productId: 1 });
// The one index that doesn't start with orgId (ADR 0012): the sweep is maintenance across
// every shop, runs unscoped, and is the only query that uses it.
storedObjectSchema.index({ deleteAfter: 1 });

export type StoredObjectDocument = HydratedDocumentFromSchema<typeof storedObjectSchema>;

export const StoredObjectModel = model('StoredObject', storedObjectSchema, 'storedObjects');

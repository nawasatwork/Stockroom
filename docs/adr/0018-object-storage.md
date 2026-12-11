# ADR 0018: Product images in S3-compatible storage (RustFS locally, Backblaze B2 in production)

- **Status:** Accepted (2026-12-11)
- **Date:** 2026-12-10

## Context

Products need images. Files don't belong in MongoDB (Atlas M0 has 512 MB) or on a serverless function's disk, and a 2 MB upload shouldn't pass through a Vercel Function. The project is free with no card (ADR 0005). M0 planned MinIO for local development; MinIO's image has since been removed.

Facts checked on 2026-12-10 (design note): Cloudflare R2 needs a card; Backblaze B2 offers 10 GB free without one and an S3 API with presigned `PUT` (not `POST`) uploads, but a public bucket needs a payment history or card payment; RustFS replaces MinIO locally; Vercel Blob is free but has its own protocol and no local emulator.

## Decision

1. **One S3 code path:** RustFS in Docker Compose (local, CI, e2e) and Backblaze B2 in production, with the same client. Requests and presigned URLs are signed with `aws4fetch` (SigV4 over `fetch`). Config: `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` (secret, Vercel only).
2. **Uploads go straight from the browser to storage**, with permission from the API:
   1. The dashboard asks `POST /products/:id/image-uploads` with `{ contentType, size }`. The API checks the role, the type (`image/jpeg`, `image/png`, `image/webp`; **no SVG**, which can carry scripts), the size (≤ 2 MB), the image count (≤ 8 per product) and the shop's storage cap (50 MB), records a pending upload with a random key `orgs/<orgId>/products/<productId>/<random>`, and returns a presigned `PUT` URL valid for 5 minutes, with **`Content-Type` and `Content-Length` signed in**, so the browser can't send a different type or size. (Whether B2 enforces a signed `Content-Length` isn't stated in its docs; it is tested against B2 in the images PR. The size check in the next step catches an oversized file either way.)
   2. The browser `PUT`s the file to that URL.
   3. The dashboard calls `POST /products/:id/images` with the upload id. The API checks the stored object with a `HEAD` (it exists, size and type match) and reads its first bytes to **check the magic number** (JPEG, PNG or WebP signatures), so a renamed file is refused. Only then does it become a product image. Pending uploads that are never completed expire (TTL), and their objects are deleted by the scheduled sweep.
3. **The bucket is private; reads use signed URLs.** The API returns image URLs presigned for `GET`, signed locally (no network call). The signing time is rounded down to the start of the UTC day and the URL is valid for 7 days, so the same image has the same URL all day and browsers and CDNs can cache it. Nobody can list the bucket or reach an image without a URL the API gave out.
4. **Files are served from the storage domain**, never from the dashboard's origin, so even a file that slipped through can't run script on our origin. The dashboard's Content Security Policy adds the storage origin to `img-src` and `connect-src` (for the upload).
5. **Deleting an image** removes it from the product at once and deletes the object after the response (`runAfterResponse`); a failed delete is logged and retried by the sweep.
6. **Bucket CORS** (allow `PUT` from the dashboard origin) is applied by a small script in the repo, the same for RustFS and B2, so it is configuration as code.

## Alternatives considered

- **Vercel Blob.** No new account and 1 GB free, but a different upload protocol and no local emulator: two code paths, and local development unlike production.
- **Cloudflare R2.** Generous and S3-compatible, but needs a card on file.
- **Supabase Storage.** S3-compatible with 1 GB free, but adds a third platform for one feature, and free projects pause when idle.
- **A public B2 bucket.** Simpler URLs and caching, but needs a card payment to enable.
- **Uploading through the API.** Simple, but every byte passes through a function with a 4.5 MB request limit, and costs function time.
- **The AWS SDK.** Correct and complete, but many packages for four calls (presign `PUT`, presign `GET`, `HEAD`, `DELETE`, plus `PutBucketCors`).

## Verified while building (2026-12-12)

- Against RustFS 1.0.7: an upload with another type or size than the signed ones is refused with 403, as are unsigned reads and expired URLs; CORS allows only the listed origins (tests in `apps/api/test/storage.test.ts`, run in CI).
- `aws4fetch` excludes `Content-Type` and `Content-Length` from signatures unless `allHeaders: true`; the client sets it.
- Backblaze B2's docs say a key restricted to one bucket can't change bucket settings, CORS included. The API's key stays restricted; CORS is set once with a temporary key (DEPLOYMENT.md).

## Consequences

- A new account (Backblaze B2, no card) and five environment variables in Vercel.
- RustFS joins Docker Compose and the CI end-to-end job.
- Image URLs change once a day; the dashboard and shop page must not store them, only the image ids.
- No image resizing in M2: the dashboard shows images at a fixed size. Thumbnails are a later improvement.

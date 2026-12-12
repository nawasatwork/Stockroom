# M2 design note: Catalogue, inventory and orders

- **Status:** Accepted (2026-12-11); done (2026-12-13)
- **Date:** 2026-12-10
- **Related ADRs:** [0015 money](../adr/0015-money.md), [0016 inventory and reservations](../adr/0016-inventory-and-reservations.md), [0017 order state machine](../adr/0017-order-state-machine.md), [0018 object storage](../adr/0018-object-storage.md)

## Goal

A shop can list what it sells and take orders without ever selling the same last item twice. M2 is done when:

1. Owners and admins manage products with variants (SKU, price, stock) and images; any member adjusts stock, with a reason that is kept.
2. Orders come from two places: **staff** enter them in the dashboard (phone and email orders), and **customers** check out on the shop's public page. Both use the same order service.
3. **No overselling.** Placing an order reserves stock atomically; a test fires many simultaneous checkouts at the last unit and exactly one succeeds. Unpaid reservations expire and their stock comes back.
4. Orders follow one state machine (pending → paid → fulfilled, with cancel and refund); illegal transitions are rejected, also under concurrency.
5. Lists are paginated with cursors, searchable and filterable, and every query has an index that starts with `orgId`.
6. Everything is tenant-scoped through the M1 plugin, audited, deployed and covered by Playwright.

Payment itself is M3 (Stripe). In M2, staff mark orders as paid by hand; the public checkout ends with "order placed, awaiting payment".

## Out of scope

- Taxes, shipping rates, discounts and coupons. Totals are the sum of the lines.
- More than one currency per shop, and currency conversion.
- Partial fulfilment and partial refunds (partial refunds are an M3 stretch).
- Customer accounts. Customers check out with an email address; their order page is reached through a private link.
- Emails to customers (they need a queue and a domain: M4).
- CSV and FTP catalogue import (M4), several stock locations.

## What we found before designing (verified 2026-12-10)

- **MinIO is gone for local development:** its repository was archived and its Docker image removed. **RustFS** (Apache 2.0, stable 1.x, `rustfs/rustfs:1.0.7`) is the closest drop-in: one container, S3 API on port 9000, console on 9001.
- **Cloudflare R2 needs a card on file even for its free tier**, so it is ruled out (no-card rule).
- **Backblaze B2** gives 10 GB free with no card and speaks the S3 API, including presigned `PUT` uploads (not browser `POST` form uploads). **But the first public bucket needs a payment history or a small card payment** (Backblaze's own docs). So the bucket is **private**, and the API hands out signed read URLs (ADR 0018). What B2 does when a card-less account goes over 10 GB is not documented, so the app caps storage per shop well below it.
- **Vercel Blob** (1 GB free, no card) was the alternative; it was not chosen because its upload protocol differs from S3 and it has no local emulator, which would mean two storage code paths.
- **Vercel Cron on Hobby runs at most once a day.** The newer Vercel **Schedules** allow every 15 minutes on Hobby. Neither is needed for correctness (ADR 0016 releases expired reservations on demand); one of them is a backstop, chosen in the deploy PR.
- **`aws4fetch`** (MIT, no dependencies) signs S3 requests and presigned URLs with `fetch`, the same approach as the M1 mailer. Its last release is from 2024; request signing (SigV4) is a finished specification.

## Data model

All new collections are tenant-scoped (ADR 0012) and every index starts with `orgId`.

**`organisations`** (existing) gains:

- `currency`: ISO 4217 code (ADR 0015). Chosen when the shop is created; changeable only while the shop has no products. Existing shops get `USD`.
- `shopOpen`: whether the public shop page is live. Default `false`; only the owner changes it.
- `orderSeq`: counter for human-friendly order numbers, kept in a separate `counters` document so order traffic never conflicts with membership changes (the `membershipVersion` lock from M1).

**`products`**: `name`, `description`, `status` (`draft` | `active` | `archived`), `images` (ordered list of `{ id, key, contentType, size }`), `searchTokens` (lowercased words of the name, for search), timestamps. Only `active` products appear in the shop.

**`variants`**: `productId`, `sku` (unique per shop), `title` (for example "Red / L", empty for a product with one variant), `priceMinor` (integer, ADR 0015), `onHand`, `reserved`, `position`. Every product has at least one variant; a simple product has exactly one. Stock lives here because it is updated on its own, often concurrently (ADR 0016).

**`stockMovements`**: append-only ledger. `variantId`, `onHandDelta`, `reservedDelta`, `reason` (`adjustment` | `order_placed` | `order_paid` | `order_cancelled` | `order_expired` | `order_refunded`), `orderId`, `actorUserId`, `note`, `at`. Written in the same transaction as the stock change, so "why is this number what it is?" always has an answer, and tests can check that the ledger adds up to the stock.

**`orders`**: `number` (per shop, starting at 1001), `source` (`staff` | `checkout`), `status` (ADR 0017), `customer` (`{ email, name }`), `currency`, `lines` (`{ variantId, productId, sku, name, unitPriceMinor, quantity, lineTotalMinor }`, a snapshot: later price changes don't touch existing orders), `totalMinor`, `holdUntil` (pending only), `history` (`{ from, to, at, actorUserId, reason }`), `publicTokenHash` (checkout orders: the customer's private link, stored as SHA-256 like invite tokens), `createdBy`.

**`uploads`**: pending image uploads (`productId`, `key`, `contentType`, `size`, `expiresAt`), with a TTL index. An upload becomes a product image only after the API has checked the stored object (ADR 0018).

## API

Under `/api/orgs/:orgId` (members only; the M1 access middleware):

| Method and path                                  | Who          | What                                                                                               |
| ------------------------------------------------ | ------------ | -------------------------------------------------------------------------------------------------- |
| `GET /products`                                  | members      | Cursor-paginated list; `q` (search), `status`, `stock` (`in`/`low`/`out`)                          |
| `POST /products`, `PATCH /products/:id`          | owner, admin | Create (with its first variant) and edit                                                           |
| `POST /products/:id/variants`, `PATCH`, `DELETE` | owner, admin | Variants; a variant with stock movements is archived, not deleted                                  |
| `POST /variants/:id/stock-adjustments`           | members      | `{ delta, note }`; refused if it would take `onHand` below `reserved`                              |
| `POST /products/:id/image-uploads`               | owner, admin | `{ contentType, size }` → presigned `PUT` URL (ADR 0018)                                           |
| `POST /products/:id/images`                      | owner, admin | `{ uploadId }`: checks the uploaded object, adds it to the product                                 |
| `DELETE /products/:id/images/:imageId`           | owner, admin |                                                                                                    |
| `GET /orders`, `GET /orders/:id`                 | members      | Paginated list with `status` and `q` (number, email) filters                                       |
| `POST /orders`                                   | members      | Staff order: `{ customer, lines }`                                                                 |
| `POST /orders/:id/transitions`                   | depends      | `{ to, reason }`: `paid` and `fulfilled` by members; `cancelled` and `refunded` by owner and admin |
| `GET /stock-movements`                           | members      | Ledger, filterable by variant                                                                      |
| `PATCH /` (the org)                              | owner        | `currency` (while no products), `shopOpen`                                                         |

Public, under `/api/shop/:slug` (no sign-in; a closed or unknown shop is a 404):

| Method and path      | What                                                                                           |
| -------------------- | ---------------------------------------------------------------------------------------------- |
| `GET /`              | Shop name and currency                                                                         |
| `GET /products`      | Active products with variants, prices and availability ("in stock", "only 3 left", "sold out") |
| `POST /checkout`     | `{ customer, lines }` → pending order, its number, total, hold time and a private order link   |
| `GET /orders/:token` | The customer's order status, by the token from their link                                      |

New error codes for `docs/problems.md`: `OUT_OF_STOCK` (409, lists the SKUs), `INVALID_TRANSITION` (409), `SKU_TAKEN` (409), `CURRENCY_LOCKED` (409), `UPLOAD_INVALID` (422), `STORAGE_QUOTA_EXCEEDED` (409).

### Roles

- **Catalogue** (products, variants, prices, images) and **cancel or refund**: owner and admin. These change what customers pay or what the shop is owed.
- **Stock adjustments, staff orders, mark paid, mark fulfilled**: every member. That is the daily work of staff.
- **Currency and opening the shop**: owner only.

### Pagination and search

- **Cursors, not pages.** The cursor is the last item's sort value and `_id`, base64url-encoded; the next page asks for items after it. Stable while items are added, and every page is an index range scan. A malformed cursor is a 400.
- **Sort orders:** newest first (`orgId, createdAt, _id`) and name (`orgId, nameLower, _id`).
- **Search** without a search engine (Atlas Search isn't available in the local Docker MongoDB): the name is split into lowercased words stored in `searchTokens` (multikey index `orgId, searchTokens`); a query matches products where some word starts with each typed term (`^term`, which uses the index). SKUs match by prefix on the variants index. Enough for a small shop's catalogue; a real search engine is a later concern.
- **Filters** combine with both: `status`, and stock `in` / `low` (5 or fewer available) / `out`.

## Public shop

- Same dashboard app, routes `/shop/:slug`, `/shop/:slug/cart`, `/shop/:slug/orders#token=...`. The cart lives in `localStorage`.
- **The main abuse is holding stock without paying** (a bot "buying" everything). Limits: per-IP checkout rate limit (Redis, ADR 0013 style), at most 10 units per line and 20 lines per order, at most 3 pending orders per customer email per shop, and a short hold (30 minutes) after which stock returns (ADR 0016).
- Checkout requests carry no cookies, so the CSRF middleware's "no cookies" rule applies; the rate limit is the guard.
- The customer's link has a 256-bit token in the URL fragment (like invites and email links), stored hashed.
- **Customer emails are personal data.** They are shown only to the shop's members, never logged, and the order page by token shows the email masked.

## Dashboard

- **Catalogue:** product list with search, filters and cursor "load more"; product page with variants, prices, stock, images (drag to reorder) and the stock history of each variant.
- **Orders:** list with status filters; order page with lines, history and the allowed transitions as buttons; "New order" for staff orders with a variant picker.
- **Shop settings:** currency, open or closed, and the public link.
- Money is typed as text and converted with the shared helpers (ADR 0015), never through floating point.
- Also folded in from M1: the "this organisation doesn't exist" message gets a link back to your organisations.

## New dependencies (approval needed)

| Package                                | Why                                                                                                         | Alternatives                                                                                                               |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `aws4fetch` (API), approved 2026-12-11 | Sign S3 requests and presigned URLs (SigV4) for RustFS and B2, using `fetch`. MIT, no dependencies, ~10 kB. | AWS SDK v3 (`@aws-sdk/client-s3` + presigner): many packages for four calls. Hand-written SigV4: easy to get subtly wrong. |

Nothing else: money uses integers and `Intl`, search uses MongoDB indexes, the schedule is Vercel configuration.

## Decided while building

- **PR 2 (2026-12-11):** settings are one owner-only `PATCH /orgs/:orgId` (name, currency, shop open), audited as `org.updated` with `{ field: { from, to } }` for the fields that really changed. Shops from M1 have no `currency` stored; Mongoose's default reads them as `USD`, so no migration is needed. The currency lock (`CURRENCY_LOCKED`) comes with products in PR 3, the first time it can apply.
- **PR 3 (2026-12-11):**
  - Two new problem codes: `INSUFFICIENT_STOCK` (409, an adjustment would take stock below zero or below what pending orders hold, or archiving a variant that still holds reserved units) and `LAST_VARIANT` (409, a product always keeps one active variant). `SKU_TAKEN` and `CURRENCY_LOCKED` were already planned.
  - `DELETE` on a variant archives it rather than removing it: orders and the ledger keep pointing at it. Archived variants are listed last and can't be adjusted.
  - The stock filter and SKU search run on the variants collection first (`distinct('productId')` with the same `orgId`-first indexes), then the product query takes `_id: { $in: ... }`. Fine for a small shop's catalogue; a stored "available" summary on the product is the upgrade if it ever gets slow.
  - A cursor remembers its sort order; a cursor from the other order is a 400, like a made-up one.
  - Catalogue edits are audited after the transaction commits (audit writes stay outside transactions, as in M1). Stock adjustments are not audited: the ledger already records who, when, how much and why.
  - The opening stock of a new variant is a ledger entry ("Opening stock"), so the ledger always adds up to `onHand`.
- **PR 4 (2026-12-11):**
  - A shop now opens on its Products tab instead of Members: the catalogue is the daily work of every role.
  - The list's search, filters and sort live in the URL (bookmarkable, survive a reload); defaults stay out of it. The search box waits for a 300 ms pause before asking the API, and follows the URL when it changes from outside (Back).
  - Prices are typed as text and converted with `parseMoney` before anything is sent; edits send only the fields that changed, so the audit log shows real changes.
  - Stock is changed with "Add units" or "Remove units" and a quantity, not a signed number, so a missing minus sign can't add stock by mistake.
  - The dashboard bundle crossed Vite's 500 kB warning (509 kB, 152 kB gzipped). Splitting the routes into lazily loaded chunks is left for PR 9, where it can be measured with every M2 page in place.
- **PR 5 (2026-12-12):**
  - Checked against RustFS before building on it: a presigned `PUT` with `Content-Type` and `Content-Length` signed in is refused (403) for any other type or size; unsigned reads are refused; expired URLs are refused; CORS allows only the listed origins. `aws4fetch` leaves those two headers out of signatures by default; `allHeaders: true` signs them in.
  - Objects that aren't (or are no longer) a product image are records in `storedObjects` (`upload` or `removed`) with a `deleteAfter` time, so the bucket never holds a forgotten file. Completing an upload needs `expiresAt` (15 minutes) not to have passed; the sweep only takes records an hour after that, so the two can't race. This collection has the one index that doesn't start with `orgId`, for the sweep across shops.
  - Image order is changed with `PUT /products/:id/images/order` (every image id, once) and "earlier/later" buttons in the dashboard, not drag and drop: simpler, and usable from a keyboard.
  - The image count counts unfinished uploads, so starting many uploads at once can't exceed 8; adding an image is also conditional on a free slot. The 50 MB shop cap is checked when the upload is granted, so two uploads at the same moment could pass it by up to 2 MB: accepted.
  - The sweep (`sweepStoredObjects`) is written and tested; it is called on the schedule set up with the order-expiry release (PR 6/9).
  - B2: a key limited to one bucket can't change bucket settings, so CORS is set once with a temporary broader key, deleted afterwards (DEPLOYMENT.md). Whether B2 enforces a signed `Content-Length` is checked when the production bucket exists; the API's size check after the upload catches a wrong size either way.
  - Uploads failed only in the end-to-end tests: see the M2 notes ("A test header that broke uploads").
- **PR 6 (2026-12-12):**
  - The orders core is a service with no routes yet: staff routes come in PR 7 and the public checkout in PR 8, both calling the same `placeOrder`. The tests call the service inside the shop's tenant context.
  - A staff order's customer email is optional (a phone order may have none); the checkout will require it. A variant appears once per order (change the quantity instead), at most 20 lines and 1,000 units per line for staff (the checkout's 10 per line comes in PR 8). The order total must stay within the money cap, checked before anything is reserved.
  - Staff may sell a draft product (not listed online yet); a checkout only active ones. Archived products and variants are never sold. What isn't for sale is a 400 `VALIDATION_FAILED` naming each line (`lines.N.variantId`).
  - `OUT_OF_STOCK` tries every line before aborting, so it names every short SKU, with one field error per line ("Only 2 available", "CAP is sold out").
  - Order numbers come from a per-shop `counters` document incremented inside the order's transaction, so a failed order doesn't use up a number. Every order in a shop writes it, so orders in one shop queue behind each other at that step: fine for a small shop, and the race tests run in well under a second.
  - Order lines keep the variant's `title` as well as the product name, so "Mug (Red)" still reads right after the catalogue changes.
  - A pending order whose hold has run out can't be marked paid: the request releases it (cancelled, ledger `order_expired`) and answers `INVALID_TRANSITION`. Otherwise staff could take payment for stock already promised to someone else.
  - The scheduled backstop (`releaseExpiredHoldsEverywhere`) goes shop by shop, each in its own tenant context, so the orders query keeps using the `orgId`-first index: no second index exception. It is scheduled with the storage sweep in PR 9.
  - The status condition on the order and the stock guards are two separate nets: releasing a reservation twice is also refused by the variant's `reserved >= q` guard. A race where no stock moves (fulfil against refund) tests the status condition on its own.
- **PR 7 (2026-12-12):**
  - The order list is paged by order number (`before=1042`), not an opaque cursor: numbers are unique per shop and only grow, so "orders before #1042" is a stable keyset on the `(orgId, number)` index, and readable. Rows are summaries (item count, total); the full order with lines and history comes from the order page.
  - Search takes an order number ("1042" or "#1042") or the start of a customer's email, the two things staff are given on the phone. Customer names aren't searched (no index, and names repeat).
  - Every member enters orders and sees every order, with the customer's email: they need it to fulfil. Only owners and admins see the buttons for cancelling and refunding; the API enforces the same table.
  - The dashboard's buttons come from `allowedTransitions()` in the shared package. When a colleague changed the order a moment earlier, the API's `INVALID_TRANSITION` is shown as a warning and the page reloads the order, so it shows what really happened.
  - The new-order form adds a variant once and counts up on a second "Add"; quantities stay between 1 and 1,000. "Only N available when added" warns before sending; the API's `OUT_OF_STOCK` errors are shown on the lines they name.
  - Archived products and variants aren't offered in the picker; drafts are, marked "(draft)" (staff may sell them, design note PR 6).
  - The search box that follows the URL (products, PR 4) became a shared hook for both lists.
  - Back links ("← Orders") now resolve by URL path: see the M2 notes ("A back link to the wrong list").
  - The bundle is 534 kB (158 kB gzipped); route splitting is still planned for PR 9.
- **PR 8 (2026-12-12):**
  - The customer's order is read with `POST /shop/:slug/orders/lookup` and the token in the body, not `GET /orders/:token` as planned: request paths are logged (by the API and by Vercel), and the token is the only key to the order.
  - The token lookup runs inside the shop's tenant context, because the slug in the URL names the shop. So its index is `(orgId, publicTokenHash)`, partial (staff orders have no token), and needs no exception to ADR 0012, unlike invites.
  - The customer's page is `/shop/:slug/order#token=…`, and **the token stays in the address bar**, unlike emailed sign-in links. With no customer accounts and no customer emails until M4, that address is the only way back to the order, so the page asks the customer to keep it.
  - A closed shop and an unknown slug answer the same 404. The order page still works after a shop closes: the customer placed the order while it was open.
  - Availability shows the exact number only when it is low (5 or fewer: "only 3 left"). Otherwise it's "in stock" or "sold out", so the shop's stock levels aren't published. Expired holds are released before the product list is read, so an abandoned checkout doesn't show items as sold out.
  - Limits: 10 checkouts per IP per 10 minutes, 120 shop requests per IP per minute, 10 units per line, and 3 orders awaiting payment per email per shop (new code `PENDING_ORDER_LIMIT`). The last one counts only holds still running, and is counted before the transaction, so it is soft: the per-IP limit stands in front of it.
  - **Known gap until M3:** a checkout holds its stock for 30 minutes (Stripe Checkout's shortest session), but there is no online payment yet, so a staff member must mark it paid within that time or it is cancelled. The order page and footer say payment is arranged with the shop. M3 adds the payment step this hold was sized for.
  - The cart stores what was shown when an item was added (label, price, quantity), one cart per shop in `localStorage`. The checkout's answer, not the cart, is the price the customer pays; the cart page says so.
  - The shop has its own frame, outside the dashboard's: no sign-in menu and no `/api/me`, so a visit never starts a session refresh.
  - The Redis-down message for rate limits now reads "This is temporarily unavailable", since it no longer guards only sign-in.
- **PR 9 (2026-12-13):**
  - **The schedule is Vercel Schedules (beta), every 15 minutes**, not Vercel Cron: on Hobby, Cron runs at most once a day (checked in Vercel's docs, 2026-12-13), and once a day would leave an abandoned checkout's stock looking sold out on a quiet shop for hours. Schedules allow every 15 minutes on Hobby, with up to 15 minutes of jitter and 5,000 runs per billing period (this uses about 2,900). The risk of a beta is small here: correctness never depends on the schedule (ADR 0016), and the PR's preview deployment checks that Vercel accepts the configuration.
  - One route, `GET /api/cron/maintenance`, does both jobs (release expired holds in every shop, then the storage sweep). Each step is caught on its own, so a failing sweep doesn't stop the release; any failure answers 500, so the run shows as failed in Vercel's logs. No retry is needed: the next run picks up whatever is still due.
  - Vercel authenticates each run with `Authorization: Bearer <CRON_SECRET>`. The route compares in constant time, answers 404 when no secret is configured, and 401 for anything else. `CRON_SECRET` is optional like the storage settings: missing or too short, the schedule is off (reported on `/api/ready`) and the rest of the API runs.
  - Vercel can deliver a run twice. Both jobs already tolerate it: releases are conditional status changes and deleting an object twice is harmless; a test runs maintenance twice.
  - The dashboard's routes are loaded lazily (React Router `lazy`): the first download went from 553 kB to 472 kB (146 kB gzipped), and a shop visitor never downloads dashboard pages. The rest is libraries: react-dom 44%, react-router 20%, zod 19%, TanStack Query 7%; our own code is about 6%. Going further would mean replacing one of those, which isn't worth it for a dashboard; see the M2 notes ("Where the bundle's weight really is").

## Delivery plan (one PR each)

1. This design note, ADRs 0015–0018, roadmap and changelog.
2. Money helpers in `packages/shared` (parse, format, currency exponents), shop currency and settings, the M1 "not found" link.
3. Products and variants API: CRUD, SKU uniqueness, cursor pagination, search and filters, stock adjustments with the ledger, audit events, tenant-suite and cross-tenant tests.
4. Dashboard catalogue pages.
5. Images: RustFS in Docker Compose and CI, the storage client, presigned uploads with checks, signed read URLs, B2 setup and CORS script, dashboard upload.
6. Orders core: order numbers, placing an order with reservations in a transaction, the state machine, expiry release, the concurrency test.
7. Staff orders: API and dashboard pages.
8. Public shop: API with rate limits, shop pages, cart, checkout, customer order page.
9. Playwright journeys, deploy (B2, schedule), docs, blog notes.

## Risks

| Risk                                                  | Mitigation                                                                                                                                        |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| A hot item makes many transactions conflict and retry | Lines are reserved in a fixed order (by variant id); retries are built into Mongoose's `transaction()`; the concurrency test measures it          |
| Stock held by unpaid orders that nobody releases      | Release on demand at checkout and on order reads, plus a scheduled backstop (ADR 0016)                                                            |
| B2 behaviour past 10 GB without a card is unknown     | Per-shop storage cap (50 MB) and image size cap (2 MB); usage checked in the deploy PR                                                            |
| Uploaded files that aren't images, or are malicious   | Type and size signed into the upload URL, magic bytes checked before an upload becomes an image, no SVG, files served from B2's domain (ADR 0018) |
| A payment arriving after the hold expired (M3)        | Recorded as a risk for M3's webhook design; the state machine already rejects `cancelled → paid`                                                  |
| Customer emails leaking                               | Members only, never logged, masked on the public order page                                                                                       |

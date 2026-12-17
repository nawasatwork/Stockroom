# API error codes

Every error response from the Stockroom API uses [RFC 9457 Problem Details](https://www.rfc-editor.org/rfc/rfc9457) with content type `application/problem+json` ([ADR 0004](adr/0004-error-response-format.md)):

```json
{
  "type": "https://github.com/nawasatwork/Stockroom/blob/main/docs/problems.md#not-found",
  "title": "Not found",
  "status": 404,
  "detail": "No route for GET /api/nope",
  "instance": "/api/nope",
  "code": "NOT_FOUND",
  "requestId": "4f1c2a9e-0b7d-4c3e-9a61-2f8e5d7c1b30"
}
```

- **Switch on `code`**, not on `title` or `detail`; those are for humans and may change.
- **`requestId`** is also in the `X-Request-Id` response header and on every server log line for the request. Quote it when reporting a problem.
- **`instance`** is the request path without its query string.

The section anchors below are the `type` URLs.

## validation-failed

`400` · `VALIDATION_FAILED`. The request body, query or parameters did not match the expected schema. `errors` lists each problem:

```json
"errors": [{ "path": "price", "message": "Invalid input: expected int, received number" }]
```

## malformed-json

`400` · `MALFORMED_JSON`. The body was sent as JSON but could not be parsed.

## payload-too-large

`413` · `PAYLOAD_TOO_LARGE`. The JSON body is larger than the limit (100 kB; 256 kB for the Stripe webhook).

## unsupported-media-type

`415` · `UNSUPPORTED_MEDIA_TYPE`. A `POST`, `PUT`, `PATCH` or `DELETE` request had a body that was not `application/json`. The API only accepts JSON, which also means HTML forms on other sites cannot submit to it ([ADR 0010](adr/0010-csrf-protection.md)).

## csrf-rejected

`403` · `CSRF_REJECTED`. A state-changing request carrying sign-in cookies came from another site, or from a browser context that did not prove it came from the Stockroom dashboard. Requests from the dashboard itself never see this; if you do, the page was probably opened from a different address than the configured one ([ADR 0010](adr/0010-csrf-protection.md)).

## unauthenticated

`401` · `UNAUTHENTICATED`. The request needs a signed-in user, and it has no valid access token: it was never signed in, the 10-minute access token expired, or the session was signed out. The dashboard responds by calling `POST /api/auth/refresh` once and retrying; if that fails too, it shows the sign-in page ([ADR 0009](adr/0009-sessions-and-tokens.md)).

## refresh-superseded

`401` · `REFRESH_SUPERSEDED`. Returned by `POST /api/auth/refresh` when another request (usually another tab) refreshed the same session a moment earlier. Nothing is wrong: the browser already holds the new cookie, so the client should simply retry its original request. The session is not affected ([ADR 0009](adr/0009-sessions-and-tokens.md)).

## invalid-credentials

`401` · `INVALID_CREDENTIALS`. Sign-in failed. The response is deliberately the same whether the email is unknown or the password is wrong, so it cannot be used to find out who has an account.

## token-invalid

`400` · `TOKEN_INVALID`. The link from an email (email verification or password reset) is unknown, expired, already used, or meant for something else. One answer for all of these, so a guessed token teaches nothing. Ask for a new link: verification links last 24 hours, reset links 30 minutes, and only the latest link of each kind works ([ADR 0014](adr/0014-email-verification-and-password-reset.md)).

## email-not-verified

`403` · `EMAIL_NOT_VERIFIED`. This action needs a verified email address: creating an organisation, and (from PR 8) accepting an invite. Signing in does not ([ADR 0014](adr/0014-email-verification-and-password-reset.md)). Use the link in the verification email, or ask for a new one with `POST /api/auth/resend-verification`.

## insufficient-scope

`403` · `INSUFFICIENT_SCOPE`. The API key is valid, but wasn't given the permission this address needs; `detail` names it. A key's permissions can't be changed, so make a new key that has it ([API.md](API.md)).

## idempotency-key-required

`400` · `IDEMPOTENCY_KEY_REQUIRED`. Placing an order and changing stock through the public API need an `Idempotency-Key` header: 1 to 255 visible characters without spaces, such as a UUID. Use a new value for each new request, and the same one when you repeat a request ([API.md](API.md), [ADR 0029](adr/0029-public-api.md)).

## idempotency-key-reused

`422` · `IDEMPOTENCY_KEY_REUSED`. This `Idempotency-Key` was sent in the last 24 hours with a different address or body, so it can't be a repetition. Nothing was done. Use a new value for a new request ([API.md](API.md)).

## forbidden

`403` · `FORBIDDEN`. You are a member of this organisation, but your role does not allow this action (for example, staff reading the audit log, or an admin changing roles). Outsiders never get this code: for them the organisation does not exist (`NOT_FOUND`).

## last-owner

`409` · `LAST_OWNER`. The change would leave the organisation without an owner: demoting or removing its only owner, or the only owner leaving. Make someone else owner first.

## already-member

`409` · `ALREADY_MEMBER`. The person is already a member of the organisation: when inviting them, or when accepting an invite after joining some other way. Nothing was changed.

## sku-taken

`409` · `SKU_TAKEN`. Another variant in this shop already has that SKU. SKUs are unique per shop and compared without case, so `ab-1` and `AB-1` are the same. Choose a different SKU.

## currency-locked

`409` · `CURRENCY_LOCKED`. The shop's currency can't change once it has products: their prices are in the old currency ([ADR 0015](adr/0015-money.md)).

## insufficient-stock

`409` · `INSUFFICIENT_STOCK`. The stock adjustment would leave fewer units on hand than are reserved for pending orders, or fewer than zero ([ADR 0016](adr/0016-inventory-and-reservations.md)). `detail` says how many are on hand and reserved.

## last-variant

`409` · `LAST_VARIANT`. Every product needs at least one variant, so its last active variant can't be archived. Archive the product instead.

## image-limit

`409` · `IMAGE_LIMIT`. The product already has 8 images, or the shop's images would use more than its 50 MB of storage. Remove an image first ([ADR 0018](adr/0018-object-storage.md)).

## upload-invalid

`422` · `UPLOAD_INVALID`. The uploaded file isn't what was announced: it is missing (never uploaded, or the upload expired), its size or type differs, or its first bytes aren't a JPEG, PNG or WebP image (a renamed file). Upload the image again ([ADR 0018](adr/0018-object-storage.md)).

## out-of-stock

`409` · `OUT_OF_STOCK`. Some lines of the order ask for more than is available (on hand minus what pending orders hold). Nothing was reserved: an order gets all its stock or none. `detail` names the SKUs that ran short, and `errors` has one entry per short line, such as `{ "path": "lines.1.quantity", "message": "Only 2 available" }` ([ADR 0016](adr/0016-inventory-and-reservations.md)).

## invalid-transition

`409` · `INVALID_TRANSITION`. The order can't move to that status from the one it is in: for example marking a cancelled order paid, or fulfilling an unpaid one. It also happens when someone else changed the order a moment earlier, or a pending order's hold has run out (it is then cancelled and its stock released). An order paid online can't be marked paid by hand: its payment does that. Marking it refunded asks the payment provider for the refund instead ([ADR 0021](adr/0021-payment-timing-and-refunds.md)). `detail` gives the order's current status ([ADR 0017](adr/0017-order-state-machine.md)).

## pending-order-limit

`409` · `PENDING_ORDER_LIMIT`. The public checkout refused the order because this email already has 3 orders awaiting payment in this shop whose items are still held. Pay for one of them, or wait for its hold (40 minutes) to run out. It stops one visitor from holding a shop's stock with orders they don't pay for (M2 design note, "Public shop").

## amount-below-minimum

`422` · `AMOUNT_BELOW_MINIMUM`. The order's total is below the smallest amount the payment provider accepts in this currency (for example $0.50), so it can't be paid online. The order was cancelled and its items released; nothing was charged. Add items and check out again ([M3 design note](design/m3-payments.md)).

## payment-provider-error

`502` · `PAYMENT_PROVIDER_ERROR`. The payment provider refused the request or couldn't be reached. At checkout, the order was cancelled and its items released, and nothing was charged: try again shortly. If it keeps happening, the provider may not accept the shop's currency (Stripe refuses PKR and KWD for this project's account). When cancelling an order, the order's payment page couldn't be closed, so the order was left as it was. When refunding, `detail` says which happened: the provider refused the refund (nothing was refunded, and the order shows the refund as failed: try again), or it didn't answer (the refund stays pending and is checked again automatically within 30 minutes; it can't be paid out twice) ([ADR 0019](adr/0019-payment-providers.md), [ADR 0021](adr/0021-payment-timing-and-refunds.md)).

## payment-in-progress

`409` · `PAYMENT_IN_PROGRESS`. The order can't be cancelled because the customer has just paid for it. The payment's confirmation is on its way and will mark the order paid within moments ([ADR 0021](adr/0021-payment-timing-and-refunds.md)).

## payment-window-closed

`409` · `PAYMENT_WINDOW_CLOSED`. The order's payment page has closed (after 30 minutes, or because it was cancelled), so it can no longer be paid. Nothing was charged; place the order again ([ADR 0021](adr/0021-payment-timing-and-refunds.md)).

## refund-in-progress

`409` · `REFUND_IN_PROGRESS`. A refund for this order is already on its way to the payment provider (another click, or a colleague). Nothing new was sent. The order shows as refunded, and its stock comes back, once the provider confirms it ([ADR 0021](adr/0021-payment-timing-and-refunds.md)).

## signature-invalid

`400` · `SIGNATURE_INVALID`. Only from the Stripe webhook (`POST /api/payments/stripe/webhook`). The `Stripe-Signature` header is missing, doesn't match the request body and the endpoint's secret, or is more than 5 minutes old. Nothing was processed. If real Stripe deliveries get this, `STRIPE_WEBHOOK_SECRET` doesn't belong to the endpoint (or to the `stripe listen` session) that sends them ([ADR 0020](adr/0020-webhook-processing.md)).

## import-in-progress

`409` · `IMPORT_IN_PROGRESS`. The shop has another import that is being checked or applied, or that waits to be confirmed. `detail` names its file. Wait for it, or confirm or cancel it first ([ADR 0026](adr/0026-imports-and-stored-secrets.md)).

## import-not-ready

`409` · `IMPORT_NOT_READY`. This step isn't possible for the import as it is now, and `detail` says why: it was already confirmed or cancelled, its check is more than a day old, the shop's currency has changed since, or the file changes nothing ([ADR 0026](adr/0026-imports-and-stored-secrets.md)).

## demo-read-only

`403` · `DEMO_READ_ONLY`. You are looking around the public demo, which can be read but not changed. Every request except `GET` is refused, apart from refreshing the session and signing out, and so is the Devices page, which would show other visitors ([ADR 0030](adr/0030-public-demo.md)). Create an account to try changing things.

## api-key-limit

`409` · `API_KEY_LIMIT`. The shop already has 10 API keys. Revoke one to make another ([ADR 0027](adr/0027-api-keys.md)).

## webhook-limit

`409` · `WEBHOOK_LIMIT`. The shop already has 5 webhook endpoints. Delete one to add another ([ADR 0024](adr/0024-outgoing-webhooks.md)).

## webhook-disabled

`409` · `WEBHOOK_DISABLED`. The webhook endpoint is off, so nothing can be sent to it, neither a test event nor an earlier delivery again. Turn it on first. Besides a member, three failed deliveries in a row turn it off, and so does an answer of `410 Gone` ([WEBHOOKS.md](WEBHOOKS.md)).

## delivery-pending

`409` · `DELIVERY_PENDING`. This webhook delivery can't be sent again because it is still being tried. `nextAttemptAt` says when the next attempt is due; once it is delivered or has failed for good, it can be sent again ([WEBHOOKS.md](WEBHOOKS.md)).

## rate-limited

`429` · `RATE_LIMITED`. Too many attempts in a short time: sign-in, sign-up, refresh, public checkouts, webhook test sends or imports from one network, or repeated wrong passwords for one account from one network (which blocks that account from that network for 15 minutes). In the public API: more than 60 requests in 60 seconds or 5,000 in a day from one shop, or many made-up keys from one network ([API.md](API.md)). The `Retry-After` header says how many seconds to wait ([ADR 0013](adr/0013-rate-limiting.md), [ADR 0028](adr/0028-public-api-rate-limits.md)).

## not-found

`404` · `NOT_FOUND`. No route matches, or the requested resource does not exist.

## service-unavailable

`503` · `SERVICE_UNAVAILABLE`. A dependency (database, cache, image storage) is not reachable, or image storage or the encryption key isn't configured on this server. Returned by `GET /api/ready`, by image uploads and imports when storage is missing, and by webhooks without the key. Retry later.

## internal-error

`500` · `INTERNAL_ERROR`. An unexpected error on our side. The response deliberately contains no details; the full error is in the server logs under the `requestId`.

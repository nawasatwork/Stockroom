# The public API

Another program can read and change a shop's products, stock and orders. This page explains how it works. **Every address, field and example is at [/developers](https://stockroom-henna.vercel.app/developers)**, which is made from the code, as is the [OpenAPI 3.1 document](https://stockroom-henna.vercel.app/api/v1/openapi.json) for tools ([ADR 0029](adr/0029-public-api.md)).

## Start

1. In the dashboard, open your organisation and go to **API keys** (owners and admins).
2. Name the key after the program that will use it, and choose only the permissions it needs.
3. Copy the key (`srk_…`). It is shown only once. Anyone who has it can do what it allows, so keep it like a password: not in a web page, not in a repository.

```bash
curl -H "Authorization: Bearer srk_..." https://stockroom-henna.vercel.app/api/v1/shop
```

```json
{
  "id": "6b211bc314ce2de3a1784df8",
  "name": "Acme Supplies",
  "slug": "acme-supplies",
  "currency": "USD",
  "open": true
}
```

In Windows PowerShell write `curl.exe` instead of `curl`, which is a different command there.

The key says which shop you mean, so no address contains a shop id. A key stops working on its expiry date, or at once when someone revokes it. To replace one without a break, make the new key first, switch the program over, then revoke the old one.

## Addresses

All start with `/api/v1`.

| Address                                      | Permission       | What it does                                      |
| -------------------------------------------- | ---------------- | ------------------------------------------------- |
| `GET /shop`                                  | any key          | the key's shop                                    |
| `GET /products`, `GET /products/:id`         | `products:read`  | filters: `q`, `status`, `limit`, `cursor`         |
| `GET /variants?sku=`                         | `products:read`  | finds one by its whole SKU, case ignored          |
| `POST /products`                             | `products:write` | creates a product with its first variant          |
| `PATCH /products/:id`                        | `products:write` | name, description, status                         |
| `PATCH /variants/:id`                        | `products:write` | SKU, title, price                                 |
| `POST /variants/:id/stock-adjustments`       | `products:write` | adds or removes stock; needs an `Idempotency-Key` |
| `GET /orders`, `GET /orders/:id`             | `orders:read`    | filters: `status`, `limit`, `cursor`              |
| `POST /orders`                               | `orders:write`   | places an order; needs an `Idempotency-Key`       |
| `POST /orders/:id/pay`, `/fulfil`, `/cancel` | `orders:write`   | moves an order on                                 |

- **Product statuses:** `draft`, `active`, `archived`. **Order statuses:** `pending`, `paid`, `fulfilled`, `cancelled`, `refunded`.
- **Amounts** are whole numbers in the currency's smallest unit: `1500` is 15.00 USD. Fields with an amount end in `Minor`.
- **`available`** is what can still be sold: `onHand` minus what unpaid orders hold (`reserved`).
- **Image addresses change daily.** Store the image's `id`, not its `url`.
- **`orders:read` includes customers' names and email addresses.** You are responsible for what you do with them.

A filter that doesn't exist is refused with `400`, so a typing mistake can't look like an answer to your question.

## Writing, and repeating safely

```bash
curl -X POST https://stockroom-henna.vercel.app/api/v1/orders \
  -H "Authorization: Bearer srk_..." \
  -H "Idempotency-Key: 7c1e0c5e-6a0b-4a52-9a59-0f6f0f1c2d3e" \
  -H "Content-Type: application/json" \
  -d '{"customer":{"name":"Grace Customer"},"lines":[{"variantId":"6b211bc414ce2de3a1784dfb","quantity":2}]}'
```

A request can succeed and its answer still get lost on the way. Your program can't tell, so it has to ask again, and that must not make a second order.

- **Make a new random value for each new order or stock change,** and send it as `Idempotency-Key`. Store it before you send the request.
- **No answer, or a `5xx`? Send the same request with the same value.** If the first one worked, you get its answer again, with the header `Idempotency-Replayed: true`. This works for 24 hours.
- **The same value with a different request** is refused with `422`.
- **After an error nothing has happened,** so the same value may be used again, for example once there is stock.

The other requests need no such header, because repeating them does no harm. An order that is already paid answers `/pay` as if it had just been paid, and creating the same product again fails with `SKU_TAKEN`.

An order reserves its stock at once and holds it for 7 days; mark it paid before that. **There are no refunds through the API:** a person makes them in the dashboard. Everything a key changes appears in the shop's history under the key's name.

## Lists

Newest first, 25 at a time (`limit` up to 100):

```json
{ "data": [], "nextCursor": "eyJzIjoi..." }
```

Pass `nextCursor` back as `cursor` for the next page. On the last page it is `null`.

To follow new orders, use [webhooks](WEBHOOKS.md) instead of asking again and again.

## Limits

**60 requests in any 60 seconds, and 5,000 a day (UTC), for all keys of a shop together.** Every answer to a valid key says where you are, for whichever limit is closer:

| Header                  | Meaning                                                       |
| ----------------------- | ------------------------------------------------------------- |
| `X-RateLimit-Limit`     | the limit: `60` or `5000`                                     |
| `X-RateLimit-Remaining` | requests left                                                 |
| `X-RateLimit-Reset`     | seconds until you get one back (or, for the day, all of them) |

Over the limit the answer is `429`, with the seconds to wait in `Retry-After`. Refused requests don't count.

## Errors

Every error is JSON in one form ([RFC 9457](https://www.rfc-editor.org/rfc/rfc9457)). Decide by `code`; `title` and `detail` are for people and may change. [All codes](problems.md).

| Status | `code`                     | What to do                                           |
| ------ | -------------------------- | ---------------------------------------------------- |
| `400`  | `VALIDATION_FAILED`        | `errors` names each wrong value                      |
| `401`  | `UNAUTHENTICATED`          | the key is missing, wrong, expired or revoked        |
| `403`  | `INSUFFICIENT_SCOPE`       | `detail` names the missing permission                |
| `400`  | `IDEMPOTENCY_KEY_REQUIRED` | send an `Idempotency-Key`                            |
| `404`  | `NOT_FOUND`                | not there, or not in this shop                       |
| `409`  | `OUT_OF_STOCK` and others  | the shop's state doesn't allow it; `detail` says why |
| `422`  | `IDEMPOTENCY_KEY_REUSED`   | use a new value for a new request                    |
| `429`  | `RATE_LIMITED`             | wait for `Retry-After` seconds                       |
| `5xx`  |                            | our fault: try again, and quote the `requestId`      |

## What we promise

Version 1 only grows. New fields, new addresses and new values (an order `source`, for example) may appear, so ignore what you don't know. Nothing is removed and nothing changes its meaning; that would be `/api/v2`.

# The public API

Another program can read a shop's products, stock and orders. This page covers what exists today: reading. Creating orders and changing stock come next, together with a complete reference made from the code ([ADR 0029](adr/0029-public-api.md)).

## Start

1. In the dashboard, open your organisation and go to **API keys** (owners and admins).
2. Name the key after the program that will use it, and choose only the permissions it needs.
3. Copy the key (`srk_…`). It is shown only once. Anyone who has it can read what it allows, so keep it like a password: not in a web page, not in a repository.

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

All are `GET` and start with `/api/v1`.

| Address         | Permission      | Filters                                       |
| --------------- | --------------- | --------------------------------------------- |
| `/shop`         | any key         |                                               |
| `/products`     | `products:read` | `q`, `status`, `limit`, `cursor`              |
| `/products/:id` | `products:read` |                                               |
| `/variants`     | `products:read` | `sku` (required; the whole SKU, case ignored) |
| `/orders`       | `orders:read`   | `status`, `limit`, `cursor`                   |
| `/orders/:id`   | `orders:read`   |                                               |

- **Product statuses:** `draft`, `active`, `archived`. **Order statuses:** `pending`, `paid`, `fulfilled`, `cancelled`, `refunded`.
- **Amounts** are whole numbers in the currency's smallest unit: `1500` is 15.00 USD. Fields with an amount end in `Minor`.
- **`available`** is what can still be sold: `onHand` minus what unpaid orders hold (`reserved`).
- **Image addresses change daily.** Store the image's `id`, not its `url`.
- **`orders:read` includes customers' names and email addresses.** You are responsible for what you do with them.

A filter that doesn't exist is refused with `400`, so a typing mistake can't look like an answer to your question.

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

| Status | `code`               | What to do                                      |
| ------ | -------------------- | ----------------------------------------------- |
| `400`  | `VALIDATION_FAILED`  | `errors` names each wrong value                 |
| `401`  | `UNAUTHENTICATED`    | the key is missing, wrong, expired or revoked   |
| `403`  | `INSUFFICIENT_SCOPE` | `detail` names the missing permission           |
| `404`  | `NOT_FOUND`          | not there, or not in this shop                  |
| `429`  | `RATE_LIMITED`       | wait for `Retry-After` seconds                  |
| `5xx`  |                      | our fault: try again, and quote the `requestId` |

## What we promise

Version 1 only grows. New fields, new addresses and new values (an order `source`, for example) may appear, so ignore what you don't know. Nothing is removed and nothing changes its meaning; that would be `/api/v2`.

# ADR 0029: A small, versioned public API, described by the schemas that check it

- **Status:** Proposed
- **Date:** 2026-12-16
- **Builds on:** [ADR 0004](0004-error-response-format.md), [ADR 0027](0027-api-keys.md), [ADR 0028](0028-public-api-rate-limits.md)

## Context

The dashboard's API changes whenever the dashboard does. Once other people's programs depend on an address or a field, changing it breaks them. Those programs also retry: if the answer to "create an order" gets lost, they send it again, and the shop has two orders.

## Decision

1. **Its own routes under `/api/v1`, with their own response shapes,** over the same services the dashboard uses. Rules (stock, the order state machine, tenant isolation) exist once; only the outer layer is separate, so the dashboard can change without breaking anyone.
2. **What it offers:**

   | Scope            | Routes                                                                                                 |
   | ---------------- | ------------------------------------------------------------------------------------------------------ |
   | any key          | `GET /shop`                                                                                            |
   | `products:read`  | `GET /products`, `GET /products/:id`, `GET /variants?sku=`                                             |
   | `products:write` | `POST /products`, `PATCH /products/:id`, `PATCH /variants/:id`, `POST /variants/:id/stock-adjustments` |
   | `orders:read`    | `GET /orders`, `GET /orders/:id`                                                                       |
   | `orders:write`   | `POST /orders`, `POST /orders/:id/pay`, `POST /orders/:id/fulfil`, `POST /orders/:id/cancel`           |

   **No refunds.** Money only goes back when a person decides it. Images, imports and webhooks stay in the dashboard.

3. **Version 1 only grows.** New fields and routes may appear; nothing is removed or changes its meaning. Anything else would be `/api/v2`. Clients are told to ignore fields they don't know.
4. **Creating an order and adjusting stock need an `Idempotency-Key` header.** The key and the answer are stored for 24 hours, in the same transaction as the change. The same key again returns the first answer. The same key with a different body is `422`, the rule that surprised us at Stripe in M3. Without the header the answer is `400`: an optional safety is the one people leave out.
5. **The documentation comes from the code.** The zod schemas that check requests and answers are turned into JSON Schema with zod's own `z.toJSONSchema`, and a list of routes adds the rest. The result is an OpenAPI 3.1 document at `/api/v1/openapi.json`. Tests compare it with the real router, so a route can't exist without being described, or be described without existing. Answers in the tests are checked against the same schemas.
6. **A page at `/developers`** shows that document, with a getting-started text and `curl` examples. We render it ourselves: the usual viewers need inline styles or scripts, which our CSP forbids, and weigh more than the dashboard.

## Alternatives considered

- **Opening the dashboard's API to keys.** No extra code, and every dashboard change becomes a breaking change.
- **Writing the OpenAPI file by hand.** It is right on the first day.
- **`@asteasolutions/zod-to-openapi`.** Does this well, but the part we need is one function that zod already has.
- **Versions by date in a header,** like Stripe's. Worth it with hundreds of customers and changes every month.

## Consequences

- Two sets of response shapes to keep. That is the price of changing the dashboard freely, and a test fails if a public shape changes by accident.
- Orders made through the API have the source `api` and hold their stock for 7 days, like staff orders.

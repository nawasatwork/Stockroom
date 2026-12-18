# Load test

Three [k6](https://grafana.com/docs/k6/) scenarios against the API on a development machine. They show where the API runs out of room and whether a change helped. They don't say how much traffic the live site takes: Vercel allows load tests only on its Enterprise plan, so the live site is never load-tested ([design note](../docs/design/m5-public-api-launch.md)).

## Run it

```sh
pnpm infra:up      # MongoDB, Redis, Mailpit in Docker
pnpm load          # all three, about 3 minutes
pnpm load shop     # or one: shop, last-items, api
```

`load/run.mjs` does the rest:

1. It fills a database of its own (`stockroom-load`, Redis database 2) with the demo shop, a product with 5 left and an API key.
2. It starts the API on port 3200.
3. It runs each scenario with k6 in Docker (`grafana/k6:2.4.0`, so nothing to install) and stops the API afterwards.

Every secret is new for each run. k6's summaries go to `load/results/` (ignored by git). A scenario whose checks fail makes the command fail.

- **Before-and-after comparisons:** `ONLY=limit pnpm load shop` runs only the shop's limit part, in about 45 seconds.
- **Made-up client addresses:** k6 runs in Docker, so every request comes from one address. Each simulated visitor sends a made-up one in `X-Forwarded-For`, and the API believes it for this test only (`TRUST_PROXY=vercel`). Otherwise the per-address limits would decide the results.

## The scenarios

| Scenario     | What it does                                                                                                                                                                                      | Passes when                                                                                                   |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `shop`       | **Browsing:** 50 people at once open the shop, its products, a search and the next page, pausing a second between pages. **Limit:** then 50 clients ask for product lists with no pause for 30 s. | Browsing: under 1% errors and 95% of product pages within 500 ms. Limit: no errors (it reports how fast).     |
| `last-items` | 100 buyers press "buy" on a teapot with 5 left, all at once.                                                                                                                                      | Exactly 5 orders placed, 95 "not enough stock", nothing else, and the shop shows it sold out.                 |
| `api`        | One API key sends 2 requests a second for 59 s (about 118 in all); every fourth places an order.                                                                                                  | Exactly 60 get through (the limit is 60 in any 60 s), and the rest get a 429 with `Retry-After` within 50 ms. |

## Results

Measured on 2026-12-18 on a laptop: AMD Ryzen 5 5600H (6 cores, 12 threads), 14 GB, Windows 11, with Docker Desktop running MongoDB 8.0 (one-node replica set), Redis 8 and k6. The API is one Node 26 process, as one Vercel function is. All four rows come from one full `pnpm load` run in which every check passed.

| Scenario                   | Result                                                                                           |
| -------------------------- | ------------------------------------------------------------------------------------------------ |
| Shop, browsing (50 people) | 95% of product pages in **14 ms**; no errors                                                     |
| Shop, limit (50 clients)   | about **680 product lists a second**, 95% within 97 ms; no errors                                |
| Last items (100 buyers)    | **5 sold, 95 refused**, sold out afterwards; but an answer took **1.8 s** on average (see below) |
| API at its limit           | **60 allowed, 59 refused**; 95% of refusals within **5 ms**                                      |

### The improvement: product lists read plain data

**Finding the cause.** A CPU profile of the API during the limit part showed where the time went:

- The MongoDB driver, Mongoose and BSON together took about 45% of the CPU, and Mongoose alone 18%.
- Most of the Mongoose share was building full documents (change tracking, getters, defaults) for products and variants that the list only reads and then throws away.
- Our own code was small by comparison.

**The change.** The product list (shop, dashboard and `/api/v1/products`) now reads plain objects with `.lean()`. The tenant guard still applies, because it runs before the query (ADR 0012).

**Measured.** I ran the limit part 3 times before and 3 times after, alternating, all on the same machine:

| Product lists in 30 s | Run 1  | Run 2  | Run 3  | Per second (mean) | p95           |
| --------------------- | ------ | ------ | ------ | ----------------- | ------------- |
| Before                | 17,133 | 15,888 | 15,813 | 543               | 118 to 145 ms |
| After                 | 19,940 | 19,326 | 17,395 | 630               | 94 to 117 ms  |

That's about **16% more lists a second**, and every "after" run beat every "before" run. The spread between runs is large: this is a laptop running Docker, so read it as "clearly better", not as exactly 16%.

**The trap.** Mongoose fills in a schema's defaults only when it builds a full document. Products saved before images existed (M3) have no `images` field in the database, and a lean read gets `undefined` there.

- Read naively, an old variant without `archivedAt` would count as archived (`undefined !== null`) and disappear from the shop.
- The list now reads such fields with their defaults.
- A test saves a product and a variant the way an older version did. It checks that they list exactly as their own page shows them, and it fails if the defaults are read naively.

### What else it showed

- **Last items is correct but slow.** No overselling, but 100 buyers on the same variant at once each waited about 1.8 s. Every checkout is a transaction that changes the same stock document. I haven't measured the cause yet. The likely one is transactions colliding on that document and being retried after waiting. A real shop rarely has 100 people buying one item in the same second. If one did, the next step would be to measure that and take the stock in one conditional update before the transaction.
- **The limits work as designed.** Exactly 60 API requests in 60 seconds. Refusing a request took about 4 ms (in another run 95% were within 16 ms), so an over-eager client doesn't slow the shop down.
- **What a laptop can't show:**
  - Vercel runs many copies of the function, each with a cold start.
  - The Atlas free tier and Upstash have their own limits.
  - The network to them is far slower than Docker on the same machine.
  - The live site will be slower per request, and its limit will come from those services, not from this CPU.

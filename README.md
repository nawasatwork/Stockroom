# Stockroom

A multi-tenant commerce-operations SaaS for small online shops: team accounts with roles, products and inventory, orders and payments, catalogue import from CSV files, a live order feed, and a public API with signed outgoing webhooks.

> Work in progress. Built milestone by milestone; see [docs/ROADMAP.md](docs/ROADMAP.md). M0 (foundation), M1 (accounts, organisations and roles), M2 (catalogue, inventory, orders and the public shop), M3 (payments) and M4 (background jobs, webhooks, imports and live updates) are done. M5, the public API and the launch, is under way.

**Live:** https://stockroom-henna.vercel.app (the API is at `/api` on the same origin, e.g. [`/api/ready`](https://stockroom-henna.vercel.app/api/ready)). Hosted entirely on free tiers, so the first request after a quiet period can be slow. To look around without an account, press **Look around the demo** on the front page: a sample shop with a week of orders, read-only, for an hour; buy something in its shop and watch the order arrive. The site has no email domain of its own, so verification emails reach only the project owner: you can sign up and sign in, but creating a shop needs a verified address.

## What works today

- **Accounts:** sign-up with email verification, sign-in, password reset, and a list of signed-in devices with "sign out everywhere else". Passwords hashed with Argon2id; rotating refresh tokens with reuse detection; CSRF protection; rate limits and lockout.
- **Shops and teams:** create an organisation, invite people by email as admin or staff, change roles, remove members. Every query is scoped to one organisation by a data-layer plugin that fails loudly when it isn't; tests prove one shop can't reach another's data.
- **Catalogue:** products with variants and prices in the shop's currency (exact integer money), search and filters with cursor paging, stock adjustments with a ledger that never lets stock go below zero, even under concurrent requests. Product images upload straight from the browser to a private bucket, and are checked by the API before use.
- **CSV import:** upload a file, see every change and every mistake before anything happens, then confirm. Background jobs apply each row exactly once, even if one crashes halfway, and importing the same file again changes nothing.
- **Orders:** staff enter phone and email orders, which hold their stock until paid. Placing an order reserves every item in one transaction, so the last unit can't be sold twice (a test fires 50 checkouts at it: exactly one wins). Orders move through one state machine (paid, fulfilled, cancelled, refunded) with role rules; unpaid holds expire and release their stock.
- **Live updates:** new orders and status changes appear on the order pages within about two seconds, without reloading. Tabs share one connection, and it closes when nobody is looking.
- **Public shop:** each shop can open a page where anyone browses its active products, fills a cart and checks out without an account. The order holds its stock for 40 minutes, and the customer follows it on a private link. Abuse limits stop visitors holding stock they don't pay for.
- **Payments:** checkout opens a payment page, and the order is paid only when the provider confirms it. Events may arrive twice, late or out of order and still count once; a payment that lands after its order was cancelled is refunded automatically. Owners and admins refund from the dashboard, never twice. Two providers sit behind one interface: Stripe Checkout (test mode, signed webhooks) and a built-in simulated one. The live demo uses the simulated one, so no real money moves and no card is asked for.
- **Webhooks:** a shop's other systems get a signed message when an order is placed, paid, fulfilled, cancelled or refunded. Deliveries are retried for about a day, every attempt is logged, and failed ones can be sent again. Our server only connects to public addresses, checked at the moment of connecting. [How to receive them](docs/WEBHOOKS.md).
- **Public API:** another program reads and changes a shop's products, stock and orders with an API key that can do only what it was given, is stored as a hash, and can be revoked at any time. Each shop has 60 requests in any 60 seconds and 5,000 a day, counted exactly even when 50 arrive at once. An order sent twice, because the first answer got lost, is placed once. The [documentation](https://stockroom-henna.vercel.app/developers) is made from the code that checks the requests. [How to use it](docs/API.md).
- **Audit log** of security-relevant events, catalogue changes and orders, per shop and per account.
- **Tests:** over 840 unit and integration tests, plus Playwright journeys in a real browser on every pull request.

## Stack

TypeScript everywhere in a pnpm monorepo. **API:** Node 26, Express 5, Mongoose 9 (MongoDB replica set), Redis, zod, pino. **Dashboard:** React 19, Vite 8, React Router, TanStack Query, Tailwind 4. **Tests:** Vitest, supertest, mongodb-memory-server, Playwright. **Hosting:** Vercel (dashboard and API as a function), MongoDB Atlas, Upstash Redis. **CI:** GitHub Actions.

## Run it locally

Requires Node 26, pnpm (any recent version; the repo pins its own) and Docker.

```sh
pnpm install
cp apps/api/.env.example apps/api/.env
# then set ACCESS_TOKEN_SECRET in apps/api/.env to a random value:
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
pnpm infra:up      # MongoDB replica set, Redis, Mailpit, RustFS; waits until healthy
pnpm storage:setup # once: the local image bucket and its CORS rules
pnpm dev           # API on :3000 and dashboard on http://localhost:5173
```

The dashboard calls the API through the Vite dev server's `/api` proxy, the same way it goes through a Vercel rewrite in production ([ADR 0005](docs/adr/0005-free-tier-deployment-topology.md)). Local email lands in Mailpit at http://localhost:8025.

Checks and tests:

```sh
pnpm check                             # lint, format, type check
pnpm test                              # all tests (first run downloads a MongoDB binary)
```

End-to-end tests drive a real browser (Playwright) through the main journeys, from sign-up to a paid and refunded order. They need the Docker services (`pnpm infra:up`) and start their own API and dashboard on ports 3100 and 5174, with their own database, so a running `pnpm dev` is not affected:

```sh
pnpm --filter @stockroom/e2e exec playwright install chromium   # once
pnpm e2e
```

Error responses are documented in [docs/problems.md](docs/problems.md).

## Documentation

- [Roadmap](docs/ROADMAP.md): every milestone and its checklist
- [Changelog](CHANGELOG.md): what changed in each milestone
- [Architecture](docs/ARCHITECTURE.md): how the parts fit together
- [Security](docs/SECURITY.md): threat model, controls and accepted risks
- [Deployment](docs/DEPLOYMENT.md): production setup and free-tier limits
- [Error responses](docs/problems.md)
- [Using the API](docs/API.md): keys, addresses, limits, errors
- [Receiving webhooks](docs/WEBHOOKS.md): the messages, checking signatures, retries
- [Load test](load/README.md): where the API runs out of room, and one improvement measured
- [Architecture decision records](docs/adr/)
- [Design notes](docs/design/)
- [Build notes](docs/blog/): the hardest problems per milestone (M0 to M4)

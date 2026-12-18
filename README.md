# Stockroom

Small online shops run their products, stock, orders and payments here, each shop with its own team and its own public store. It's a multi-tenant SaaS built with MongoDB, Express, React and Node, in TypeScript throughout.

**[Open the live demo](https://stockroom-henna.vercel.app)** and press **Look around the demo**: no account needed. Buy something in the demo shop and watch the order arrive in the dashboard. The payment page is simulated, so no card is asked for.

![The dashboard's orders page: orders grouped by day, with status filters](docs/images/orders.png)

<p>
  <img src="docs/images/shop.png" alt="The public shop: products with prices, stock and an add-to-cart button" width="72%" />
  <img src="docs/images/shop-phone.png" alt="The same shop on a phone" width="22%" />
</p>

> It runs on free plans only, so the first request after a quiet period can be slow. The site has no email domain of its own, so verification emails reach only the project owner: you can sign up and sign in, but creating a shop needs a verified address. The demo shows everything without one.

## The interesting parts

- **The last item can't be sold twice.** Reserving stock is a conditional update inside the order's transaction. A test fires 50 checkouts at one unit, and exactly one wins. ([ADR 0016](docs/adr/0016-inventory-and-reservations.md))
- **One shop can't reach another's data.** A data-layer plugin checks every query for its shop, and fails loudly when the shop is missing. ([ADR 0012](docs/adr/0012-tenant-isolation.md))
- **Every payment event counts once,** even when it arrives twice, late or out of order. A payment for an order that was already cancelled is refunded automatically. ([ADR 0020](docs/adr/0020-webhook-processing.md))
- **A crash loses no work.** Emails and webhooks are jobs saved in the same transaction as the order that causes them. The queue only says "look now", so it may lose messages. ([ADR 0022](docs/adr/0022-background-jobs.md), [ADR 0023](docs/adr/0023-transactional-outbox.md))
- **The API's documentation can't drift from its code.** Both are made from the same schemas, and a test compares them with the router. ([ADR 0029](docs/adr/0029-public-api.md))
- **Measured, then improved.** Timing and a CPU profile under load cleared the first suspect. The real cause was fixed, and product lists got about 16% faster. ([load test](load/README.md))

The [build notes](docs/blog/) tell the hardest problems of each milestone, including the first attempts that were wrong.

## How it fits together

```mermaid
flowchart LR
  browser["Browser<br/>dashboard and public shops"]
  program["Another program<br/>with an API key"]

  subgraph vercel["Vercel"]
    web["React app<br/>static files"]
    api["Express API<br/>one function"]
    worker["Job worker<br/>private function"]
    queue["Queue<br/>carries job ids only"]
    cron["Schedule<br/>every 15 minutes"]
  end

  mongo[("MongoDB Atlas<br/>data, jobs, events")]
  redis[("Upstash Redis<br/>sign-in limits")]
  files[("Backblaze B2<br/>images, CSV files")]
  mail["Resend<br/>email"]
  hooks["The shop's own systems<br/>signed webhooks"]

  browser --> web
  browser -- "/api, same origin" --> api
  browser -- "signed links" --> files
  program -- "/api/v1" --> api
  api --> mongo
  api --> redis
  api -- "wake up" --> queue --> worker
  cron -- "expired holds, lost jobs" --> api
  worker --> mongo
  worker --> files
  worker --> mail
  worker --> hooks
```

There is one API, with a folder per feature area. A small team would gain nothing from microservices. [ARCHITECTURE.md](docs/ARCHITECTURE.md) goes into detail.

## What it does

- **Accounts:** sign-up with email verification, password reset, and a list of signed-in devices with "sign out everywhere else". Argon2id passwords, rotating refresh tokens with reuse detection, CSRF protection, rate limits.
- **Shops and teams:** invite people as admin or staff, change roles, and see who did what in the audit log.
- **Catalogue:** products with variants, exact integer money, search and filters, a stock ledger, and images uploaded straight from the browser.
- **CSV import:** see every change and every mistake before anything happens, then confirm. Each row is applied exactly once, even after a crash.
- **Orders:** one state machine for paid, fulfilled, cancelled and refunded, with rules per role. Unpaid orders give their stock back after a while. New orders appear on the page by themselves.
- **Public shop:** customers browse, fill a cart and check out without an account, then follow the order on a private link.
- **Payments:** Stripe Checkout (test mode) and a simulated provider behind one interface, with refunds from the dashboard.
- **Webhooks:** signed, retried for about a day, with a log of every attempt. [How to receive them](docs/WEBHOOKS.md).
- **Public API:** keys with chosen permissions, 60 requests a minute and 5,000 a day per shop, and orders that are safe to send twice. [Reference](https://stockroom-henna.vercel.app/developers), [guide](docs/API.md).

## Stack

| Part      | Built with                                                                                                   |
| --------- | ------------------------------------------------------------------------------------------------------------ |
| API       | Node 26, Express 5, Mongoose 9 on a MongoDB replica set, Redis, zod, pino                                    |
| Dashboard | React 19, Vite 8, React Router, TanStack Query, Tailwind 4                                                   |
| Tests     | Vitest, supertest, Playwright with axe, k6                                                                   |
| Hosting   | Vercel, MongoDB Atlas, Upstash, Backblaze B2, Resend, Sentry (free plans, no card)                           |
| CI        | GitHub Actions: lint, types, over 1,300 tests, browser journeys and a dependency audit on every pull request |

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

Local email lands in Mailpit at http://localhost:8025.

```sh
pnpm check         # lint, format, type check
pnpm test          # all tests (first run downloads a MongoDB binary)
pnpm --filter @stockroom/e2e exec playwright install chromium   # once
pnpm e2e           # browser journeys, on their own ports and database
pnpm load          # the load test, with k6 in Docker
```

## Documentation

- [Architecture](docs/ARCHITECTURE.md): how the parts fit together
- [Architecture decision records](docs/adr/): 31 decisions with their reasons
- [Design notes](docs/design/) and [build notes](docs/blog/), one per milestone
- [Security](docs/SECURITY.md): threat model, controls and accepted risks
- [Deployment](docs/DEPLOYMENT.md): production setup, checks and free-tier limits
- [Using the API](docs/API.md), [receiving webhooks](docs/WEBHOOKS.md), [error responses](docs/problems.md)
- [Load test](load/README.md): where the API runs out of room
- [Roadmap](docs/ROADMAP.md) and [changelog](CHANGELOG.md)

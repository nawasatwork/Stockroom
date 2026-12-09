# Stockroom

A multi-tenant commerce-operations SaaS for small online shops: team accounts with roles, products and inventory, orders and payments, catalogue import from external systems, a live order feed, and a public API with signed outgoing webhooks.

> Work in progress. Built milestone by milestone; see [docs/ROADMAP.md](docs/ROADMAP.md).

## Run it locally

Requires Node 26, pnpm (any recent version; the repo pins its own) and Docker.

```sh
pnpm install
cp apps/api/.env.example apps/api/.env
pnpm infra:up      # MongoDB replica set, Redis, Mailpit; waits until healthy
pnpm dev           # API on :3000 and dashboard on http://localhost:5173
```

The dashboard calls the API through the Vite dev server's `/api` proxy, the same way it goes through a Vercel rewrite in production ([ADR 0005](docs/adr/0005-free-tier-deployment-topology.md)). Local email lands in Mailpit at http://localhost:8025.

Checks and tests:

```sh
pnpm check                             # lint, format, type check
pnpm test                              # all tests (first run downloads a MongoDB binary)
```

Error responses are documented in [docs/problems.md](docs/problems.md).

## Documentation

- [Roadmap](docs/ROADMAP.md): every milestone and its checklist
- [Architecture decision records](docs/adr/)
- [Design notes](docs/design/)

# Stockroom

A multi-tenant commerce-operations SaaS for small online shops: team accounts with roles, products and inventory, orders and payments, catalogue import from external systems, a live order feed, and a public API with signed outgoing webhooks.

> Work in progress. Built milestone by milestone; see [docs/ROADMAP.md](docs/ROADMAP.md).

## Run the API locally

Requires Node 26, pnpm (any recent version; the repo pins its own) and Docker.

```sh
pnpm install
pnpm infra:up                          # MongoDB replica set, Redis, Mailpit; waits until healthy
cp apps/api/.env.example apps/api/.env
pnpm --filter @stockroom/api dev       # http://localhost:3000/api/health
```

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

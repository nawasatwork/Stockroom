# ADR 0002: Monorepo with pnpm workspaces

- **Status:** Accepted
- **Date:** 2026-12-05

## Context

Stockroom has an API (`apps/api`), a merchant dashboard (`apps/web`) and code both need: request and response validation schemas and their TypeScript types (`packages/shared`). If the API and the web app each define what a valid product looks like, the two definitions drift and bugs appear at the boundary.

## Decision

One Git repository, managed as a **pnpm workspace**:

```
apps/api         Express API (and, from M4, the worker entry point)
apps/web         React dashboard
packages/shared  zod schemas and types used by both
```

`packages/shared` is consumed as a workspace dependency (`"@stockroom/shared": "workspace:*"`). The zod schema is the single source of truth: the API validates requests with it and the web app validates forms with the same schema and gets the same TypeScript types via `z.infer`.

The pnpm version is pinned through the `packageManager` field in the root `package.json`, and the Node version through `.nvmrc` and `engines`, so every machine and CI run uses the same tools.

## Alternatives considered

- **Separate repositories.** Shared code would need publishing to a registry and versioning between repos. Too much ceremony for one developer and one product.
- **npm or Yarn workspaces.** They work, but pnpm installs faster, uses less disk and has a strict `node_modules` layout: a package can only import dependencies it declares. That catches "works on my machine because something else installed it" bugs.
- **Nx or Turborepo.** Useful for build caching and task graphs in large repos. With three packages, plain `pnpm -r` scripts are enough. This can be revisited if builds get slow.

## Consequences

- One pull request can change an API endpoint, its schema and the UI together, and CI checks them together.
- Tooling (TypeScript config, ESLint, Prettier) is shared from the root.
- Deploy platforms must be pointed at the right sub-folder (`apps/web` on Vercel, `apps/api` on Render), and builds must build `packages/shared` first.

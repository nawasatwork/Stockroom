# ADR 0012: Tenant isolation enforced centrally in the data layer

- **Status:** Accepted (2026-12-10)
- **Date:** 2026-12-10

## Context

Every shop (organisation) is a tenant. A single missing `orgId` filter in any query would leak one shop's products, orders or customers to another. That is the most serious bug this product can have. With dozens of queries written over several milestones, relying on every developer to remember the filter every time will eventually fail.

Options for storing tenants: a database per tenant, a collection per tenant, or shared collections with an `orgId` field.

## Decision

**Shared collections with an `orgId` field, plus one central guard that makes a forgotten filter fail loudly.**

1. **Every tenant-owned document has `orgId`**, and every index on a tenant-owned collection starts with `orgId`. Queries stay fast, and uniqueness is per tenant (for example a SKU unique within a shop, not globally).
2. **Tenant context per request.** The `/orgs/:orgId` middleware checks the caller's membership and stores `{ orgId, role }` in the existing AsyncLocalStorage request context. Outsiders get 404 (design note).
3. **A Mongoose plugin, `tenantScoped`, applied to every tenant-owned schema:**
   - On `find`, `findOne`, `countDocuments`, `updateOne`, `updateMany`, `deleteOne`, `deleteMany`, `findOneAndUpdate`, `findOneAndDelete` and `replaceOne`, it **throws** unless the filter contains an `orgId`, and that `orgId` equals the one in the request context.
   - On `aggregate`, it throws unless the first stage is a `$match` on the context's `orgId`.
   - On `save` and `insertMany`, it sets `orgId` from the context and throws if a different one was given.
   - Running without a tenant context (no request, or a non-org route) also throws. Deliberate cross-tenant work, such as background jobs in M4, must use an explicit `withTenant(orgId, fn)` or `unscoped(reason, fn)`, which shows up in code review and in the logs.
4. **Not tenant-scoped:** `users`, `sessions`, `organisations` and `memberships`. These are global by nature and are only accessed through the auth and organisation services.
5. **Tests:** a reusable test suite runs against every tenant-scoped model and checks that the plugin throws without `orgId`, with a foreign `orgId`, and with no context. In addition, every org endpoint is called by a member of org B against org A's resources, and the tests assert a 404 and that nothing changed.

## As built (PR 7, 2026-12-10)

- **The plugin** is `src/db/tenant-scoped.ts`; the context is `src/lib/tenant-context.ts`, a separate AsyncLocalStorage from the request context so that jobs and scripts can have a tenant too. `distinct` and `findOneAndReplace` are checked as well; `estimatedDocumentCount` and `bulkWrite` are refused unless unscoped; `$unset` or a different `orgId` in an update is refused; `orgId` is `immutable`.
- **A trap found by the tests:** Mongoose queries are lazy. `withTenant(id, () => Model.find(...))` returns the query unexecuted, and it would run later, after the context had ended. `withTenant` and `unscoped` therefore await the result inside the context and return a promise.
- **New documents** get `orgId` in a `pre('validate')` hook (validation runs before `pre('save')` and would otherwise reject the missing field), checked again on save.
- **The reusable suite** is `test/helpers/tenant-scoped-suite.ts`: one line per tenant-scoped model. In PR 7 it runs against a test-only model; `invites` (PR 8) is the first real one.
- **`invites` (PR 8) is the first real tenant-scoped model** and runs the reusable suite. Accepting an invite is the first deliberate cross-tenant read: the token is all the request has, so that one lookup runs in `unscoped('accept invite: find by token')` (logged), and everything after it runs in `withTenant(invite.orgId)`. Its `tokenHash` index is the only tenant-scoped index not led by `orgId`, for the same reason.
- **`auditEvents` is not tenant-scoped:** it holds account events with no org as well as org events. The org audit page reads it through the audit service with the `orgId` from the caller's membership.
- **The lint rule** forbids `connection.db` and `.collection` anywhere in `apps/api/src` outside `src/db/`.

## Alternatives considered

- **Database per tenant.** Strongest isolation, but Atlas M0 caps databases and connections, every new shop needs provisioning, and cross-tenant admin and migrations become hard. Out of proportion for small shops.
- **Collection per tenant.** The same provisioning and index problems, and MongoDB performs worse with many thousands of collections.
- **Rely on code review** ("always pass `orgId`"). This is how leaks happen. Review remains, but as a second line, not the only one.
- **A repository layer that adds `orgId` silently.** Safer than nothing, but silently adding the filter hides bugs. Throwing makes a missing tenant a loud test failure instead of quietly working, and keeps `orgId` visible in every query.

## Consequences

- A small cost per query (one check of the filter). Negligible.
- Raw driver access (`mongoose.connection.db.collection(...)`) bypasses the plugin. A lint rule (`no-restricted-syntax`) forbids it outside `src/db/`.
- Transactions (M2, no overselling) work the same way: the context travels with the async call chain.

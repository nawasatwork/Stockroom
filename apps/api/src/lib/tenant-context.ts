// Which organisation (tenant) the current code is working for (ADR 0012).
//
// Set in one place for requests: the /orgs/:orgId middleware, after it has checked that
// the caller is a member. Read by the tenantScoped Mongoose plugin, which refuses any
// query on tenant-owned data that doesn't match it. Kept apart from the request context
// because work outside requests (jobs in M4, scripts) needs a tenant too.
import { AsyncLocalStorage } from 'node:async_hooks';
import { Types } from 'mongoose';
import { getRequestContext } from './request-context.ts';

export type TenantContext =
  | { kind: 'tenant'; orgId: Types.ObjectId }
  /** Deliberately across tenants. Rare, and always with a reason that is logged. */
  | { kind: 'unscoped'; reason: string };

const storage = new AsyncLocalStorage<TenantContext>();

/**
 * Runs `fn` as the given organisation: tenant-scoped queries must match it.
 *
 * The result is awaited INSIDE the context. That matters: a Mongoose query is lazy and
 * only runs when awaited, so `withTenant(id, () => Model.find(...))` returning the bare
 * query would run it later, outside the tenant, and the plugin would refuse it.
 */
export async function withTenant<T>(
  orgId: Types.ObjectId | string,
  fn: () => T | PromiseLike<T>,
): Promise<T> {
  return storage.run({ kind: 'tenant', orgId: new Types.ObjectId(orgId) }, async () => fn());
}

/**
 * Runs `fn` with tenant checks switched off, e.g. a nightly job across every shop. The
 * reason is logged, so every use shows up in review and in the logs.
 */
export async function unscoped<T>(reason: string, fn: () => T | PromiseLike<T>): Promise<T> {
  getRequestContext()?.log.warn({ tenant: { unscoped: reason } }, 'Unscoped tenant access');
  return storage.run({ kind: 'unscoped', reason }, async () => fn());
}

/** For middleware: runs `next` (and so the rest of the request) as the organisation. */
export function enterTenant(orgId: Types.ObjectId, next: () => void): void {
  storage.run({ kind: 'tenant', orgId }, next);
}

export function getTenantContext(): TenantContext | undefined {
  return storage.getStore();
}

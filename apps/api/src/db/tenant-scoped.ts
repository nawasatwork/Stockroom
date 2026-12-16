// The tenantScoped plugin: one central guard against reading or writing another shop's
// data (ADR 0012).
//
// Applied to every tenant-owned schema. It doesn't add the orgId filter for you: it
// THROWS when a query lacks it or names another tenant. A forgotten filter becomes a
// loud test failure instead of a query that quietly works and leaks.
import {
  Schema,
  Types,
  type Aggregate,
  type MongooseDefaultQueryMiddleware,
  type Query,
} from 'mongoose';
import { getTenantContext } from '../lib/tenant-context.ts';

/** A programming error, never a user's: it means a query skipped tenant scoping. */
export class TenantScopeError extends Error {
  constructor(model: string, operation: string, problem: string) {
    super(`Tenant scope violation in ${model}.${operation}: ${problem}`);
    this.name = 'TenantScopeError';
  }
}

/** Every query operation that takes a filter. */
const FILTERED_QUERIES: MongooseDefaultQueryMiddleware[] = [
  'find',
  'findOne',
  'countDocuments',
  'distinct',
  'updateOne',
  'updateMany',
  'replaceOne',
  'deleteOne',
  'deleteMany',
  'findOneAndUpdate',
  'findOneAndReplace',
  'findOneAndDelete',
];

export function tenantScoped(schema: Schema): void {
  schema.add({ orgId: { type: Schema.Types.ObjectId, required: true, immutable: true } });

  schema.pre(FILTERED_QUERIES, function (this: Query<unknown, unknown>) {
    // `op` exists at runtime (the operation name) but isn't in Mongoose's types.
    const op = (this as unknown as { op?: string }).op ?? 'query';
    const orgId = requireTenant(this.model.modelName, op);
    if (orgId === undefined) return;
    const filter = this.getFilter();
    if (!sameOrg(filter.orgId, orgId)) {
      throw new TenantScopeError(
        this.model.modelName,
        op,
        filter.orgId === undefined ? 'filter has no orgId' : 'filter orgId is another tenant',
      );
    }
    // orgId is immutable on documents; an update must not try to move one either.
    // Reads have no update (undefined); updates have an object.
    // A pipeline update is a list of stages, each checked like an update of its own.
    const update = this.getUpdate() as Record<string, unknown> | null | undefined;
    const parts = Array.isArray(update) ? (update as Record<string, unknown>[]) : [update ?? {}];
    if (parts.some((part) => changesOrgId(part, orgId))) {
      throw new TenantScopeError(this.model.modelName, op, 'update changes orgId');
    }
  });

  // No filter at all, so there is nothing that could be scoped.
  schema.pre('estimatedDocumentCount', function (this: Query<unknown, unknown>) {
    if (getTenantContext()?.kind === 'unscoped') return;
    throw new TenantScopeError(this.model.modelName, 'estimatedDocumentCount', 'not scopable');
  });

  schema.pre('aggregate', function (this: Aggregate<unknown>) {
    const modelName = this.model().modelName;
    const orgId = requireTenant(modelName, 'aggregate');
    if (orgId === undefined) return;
    const first = this.pipeline()[0] as { $match?: Record<string, unknown> } | undefined;
    if (!sameOrg(first?.$match?.orgId, orgId)) {
      throw new TenantScopeError(modelName, 'aggregate', 'first stage must $match the orgId');
    }
  });

  // 'validate' runs before 'save' (and validation would reject a missing orgId), so new
  // documents get their orgId here; 'save' checks again in case validation was skipped.
  for (const hook of ['validate', 'save'] as const) {
    schema.pre(hook, function () {
      const modelName = (this.constructor as { modelName?: string }).modelName ?? 'document';
      const orgId = requireTenant(modelName, hook);
      if (orgId === undefined) return;
      stampOrgId(this as unknown as { orgId?: unknown }, orgId, hook);
    });
  }

  schema.pre('insertMany', function (docs: unknown) {
    const orgId = requireTenant(this.modelName, 'insertMany');
    if (orgId === undefined) return;
    for (const doc of Array.isArray(docs) ? docs : [docs]) {
      stampOrgId(doc as { orgId?: unknown }, orgId, 'insertMany');
    }
  });

  schema.pre('bulkWrite', function () {
    if (getTenantContext()?.kind === 'unscoped') return;
    throw new TenantScopeError(this.modelName, 'bulkWrite', 'not supported on tenant data');
  });
}

/** The context's orgId; undefined when deliberately unscoped. Throws with no context. */
function requireTenant(model: string, op: string): Types.ObjectId | undefined {
  const context = getTenantContext();
  if (context === undefined) throw new TenantScopeError(model, op, 'no tenant context');
  return context.kind === 'tenant' ? context.orgId : undefined;
}

/** Only an exact orgId counts: `{ $in: [...] }` or `{ $ne: ... }` would cross tenants. */
function sameOrg(value: unknown, orgId: Types.ObjectId): boolean {
  if (value instanceof Types.ObjectId) return value.equals(orgId);
  if (typeof value === 'string') return Types.ObjectId.isValid(value) && orgId.equals(value);
  if (typeof value === 'object' && value !== null && Object.keys(value).length === 1) {
    return '$eq' in value && sameOrg(value.$eq, orgId);
  }
  return false;
}

function changesOrgId(update: Record<string, unknown>, orgId: Types.ObjectId): boolean {
  // Pipeline stages that swap the whole document: no use for them, so none allowed.
  if ('$replaceWith' in update || '$replaceRoot' in update) return true;
  const candidates = [
    update.orgId,
    ...['$set', '$setOnInsert', '$addFields'].map((op) => {
      const part = update[op] as Record<string, unknown> | undefined;
      return part?.orgId;
    }),
  ];
  if (
    ['$unset', '$rename'].some((op) => {
      const part = update[op];
      // In a pipeline, $unset is a name or a list of names.
      if (typeof part === 'string' || Array.isArray(part)) return [part].flat().includes('orgId');
      return typeof part === 'object' && part !== null && 'orgId' in part;
    })
  ) {
    return true;
  }
  return candidates.some((value) => value !== undefined && !sameOrg(value, orgId));
}

/** New documents get the context's orgId; a different one given explicitly is refused. */
function stampOrgId(doc: { orgId?: unknown }, orgId: Types.ObjectId, op: string): void {
  if (doc.orgId === undefined || doc.orgId === null) {
    doc.orgId = orgId;
    return;
  }
  if (!sameOrg(doc.orgId, orgId)) {
    throw new TenantScopeError('document', op, 'document orgId is another tenant');
  }
}

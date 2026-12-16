// The reusable checks ADR 0012 requires for EVERY tenant-scoped model. A new model gets
// them with one line in its test file:
//
//   describeTenantScopedModel(InviteModel, () => ({ email: 'a@b.c', role: 'staff' }));
//
// `makeFields` returns a valid document without orgId (the plugin supplies it).
import type { Model, PipelineStage } from 'mongoose';
import { Types } from 'mongoose';
import { describe, expect, it } from 'vitest';
import { TenantScopeError } from '../../src/db/tenant-scoped.ts';
import { unscoped, withTenant } from '../../src/lib/tenant-context.ts';

/** Any tenant-scoped model, seen loosely: the suite only uses orgId and makeFields. */
export type ScopedModel = Model<Record<string, unknown>>;

export function describeTenantScopedModel(
  model: ScopedModel,
  makeFields: () => Record<string, unknown>,
): void {
  const orgA = new Types.ObjectId();
  const orgB = new Types.ObjectId();

  describe(`${model.modelName} is tenant-scoped (ADR 0012)`, () => {
    it('stamps the context orgId on new documents', async () => {
      const doc = await withTenant(orgA, () => model.create(makeFields()));
      expect(String(doc.get('orgId'))).toBe(orgA.toString());
    });

    it('refuses to create a document for another tenant', async () => {
      await expect(
        withTenant(orgA, () => model.create({ ...makeFields(), orgId: orgB })),
      ).rejects.toThrow(TenantScopeError);
    });

    it('refuses every query without a tenant context', async () => {
      await expect(model.find({ orgId: orgA })).rejects.toThrow(/no tenant context/);
      await expect(model.create(makeFields())).rejects.toThrow(/no tenant context/);
    });

    it('refuses queries whose filter lacks orgId', async () => {
      await withTenant(orgA, async () => {
        await expect(model.find({})).rejects.toThrow(/filter has no orgId/);
        await expect(model.findById(new Types.ObjectId())).rejects.toThrow(/no orgId/);
        await expect(model.countDocuments()).rejects.toThrow(/no orgId/);
        await expect(model.updateMany({}, { $set: {} })).rejects.toThrow(/no orgId/);
        await expect(model.deleteMany({})).rejects.toThrow(/no orgId/);
      });
    });

    it("refuses queries for another tenant's orgId, or for several", async () => {
      await withTenant(orgA, async () => {
        await expect(model.find({ orgId: orgB })).rejects.toThrow(/another tenant/);
        await expect(model.find({ orgId: { $in: [orgA, orgB] } })).rejects.toThrow(
          TenantScopeError,
        );
        await expect(model.deleteMany({ orgId: { $ne: orgA } })).rejects.toThrow(TenantScopeError);
      });
    });

    it('refuses updates that would move a document to another tenant', async () => {
      await withTenant(orgA, async () => {
        await expect(model.updateMany({ orgId: orgA }, { $set: { orgId: orgB } })).rejects.toThrow(
          /update changes orgId/,
        );
        await expect(model.updateMany({ orgId: orgA }, { $unset: { orgId: 1 } })).rejects.toThrow(
          /update changes orgId/,
        );
        // The same in any stage of a pipeline update.
        for (const stage of [
          { $set: { orgId: orgB } },
          { $set: { orgId: '$createdBy' } },
          { $unset: 'orgId' },
          { $unset: ['orgId'] },
          { $replaceWith: { name: 'x' } },
        ]) {
          await expect(
            model.updateMany({ orgId: orgA }, [{ $set: { x: 1 } }, stage] as PipelineStage.Set[], {
              updatePipeline: true,
            }),
          ).rejects.toThrow(/update changes orgId/);
        }
      });
    });

    it('refuses aggregations that do not start by matching the orgId', async () => {
      await withTenant(orgA, async () => {
        await expect(model.aggregate([{ $match: {} }])).rejects.toThrow(/\$match the orgId/);
        await expect(model.aggregate([{ $match: { orgId: orgA } }])).resolves.toBeInstanceOf(Array);
      });
    });

    it("sees only the context tenant's documents, and writes only them", async () => {
      await withTenant(orgA, () => model.create(makeFields()));
      await withTenant(orgB, () => model.create(makeFields()));
      await withTenant(orgB, async () => {
        const own = await model.find({ orgId: orgB });
        expect(own.length).toBeGreaterThan(0);
        expect(own.every((d) => String(d.get('orgId')) === String(orgB))).toBe(true);
        await model.deleteMany({ orgId: orgB });
      });
      const remainingA = await withTenant(orgA, () => model.countDocuments({ orgId: orgA }));
      expect(remainingA).toBeGreaterThan(0);
    });

    it('allows deliberate cross-tenant work only through unscoped()', async () => {
      const count = await unscoped('test: count across tenants', () => model.countDocuments({}));
      expect(count).toBeGreaterThanOrEqual(0);
    });
  });
}

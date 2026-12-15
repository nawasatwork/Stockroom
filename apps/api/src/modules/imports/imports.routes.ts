// HTTP layer for catalogue imports, under /orgs/:orgId/imports (ADR 0026). Mounted on the org
// router: membership and the tenant context are checked before these run. Owners and admins,
// like every other change to the catalogue.
import {
  importRowsQuerySchema,
  startImportRequestSchema,
  type Import,
  type ImportRowsResponse,
  type ImportsResponse,
  type StartImportResponse,
} from '@stockroom/shared';
import type { Request, Router } from 'express';
import type { ObjectStorage } from '../../lib/storage.ts';
import type { Jobs } from '../jobs/jobs.service.ts';
import { requireRole } from '../orgs/org-access.ts';
import { HOUR, limitByIp, type Policy } from '../rate-limit/rate-limit.ts';
import type { RateLimitStore } from '../rate-limit/store.ts';
import {
  applyImport,
  cancelImport,
  checkImport,
  getImport,
  listImportRows,
  listImports,
  startImport,
} from './imports.service.ts';

/** Each start may put 5 MB in storage and thousands of rows in the database. */
export const IMPORT_LIMIT = {
  name: 'import-ip',
  limit: 30,
  windowMs: HOUR,
} as const satisfies Policy;

export function importRoutes(
  org: Router,
  rateLimitStore: RateLimitStore,
  { storage, jobs }: { storage: ObjectStorage | null; jobs: Jobs },
): void {
  const access = (req: Request) => requireRole(req, 'owner', 'admin');

  org.get('/imports', async (req, res) => {
    const { orgId } = access(req);
    res.json({
      available: storage !== null,
      imports: await listImports(orgId),
    } satisfies ImportsResponse);
  });

  org.post('/imports', limitByIp(rateLimitStore, IMPORT_LIMIT), async (req, res) => {
    const actor = access(req);
    const input = startImportRequestSchema.parse(req.body);
    const started = await startImport(actor, storage, input);
    res.status(201).json(started satisfies StartImportResponse);
  });

  org.get('/imports/:importId', async (req, res) => {
    const { orgId } = access(req);
    res.json((await getImport(orgId, param(req, 'importId'))) satisfies Import);
  });

  org.get('/imports/:importId/rows', async (req, res) => {
    const { orgId } = access(req);
    const query = importRowsQuerySchema.parse(req.query);
    const page = await listImportRows(orgId, param(req, 'importId'), query);
    res.json(page satisfies ImportRowsResponse);
  });

  // 202: a background job does the work; the import's status says how far it is.
  org.post('/imports/:importId/check', async (req, res) => {
    const checking = await checkImport(access(req), storage, param(req, 'importId'), jobs);
    res.status(202).json(checking satisfies Import);
  });

  org.post('/imports/:importId/apply', async (req, res) => {
    const applying = await applyImport(access(req), param(req, 'importId'), jobs);
    res.status(202).json(applying satisfies Import);
  });

  org.post('/imports/:importId/cancel', async (req, res) => {
    await cancelImport(access(req), param(req, 'importId'));
    res.status(204).end();
  });
}

/** Express 5 types params as string | string[]; named params are always one string. */
function param(req: Request, name: string): string {
  const value = req.params[name];
  return typeof value === 'string' ? value : '';
}

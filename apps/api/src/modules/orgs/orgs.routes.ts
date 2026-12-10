// HTTP layer for organisations. The organisation is always chosen by the URL
// (/orgs/:orgId/...), never by a header or server-side "current org" (M1 design note).
import {
  auditLogQuerySchema,
  changeRoleRequestSchema,
  createOrgRequestSchema,
  type AuditLogResponse,
  type Member,
  type MembersResponse,
  type OrgResponse,
} from '@stockroom/shared';
import { Router, type RequestHandler } from 'express';
import type { AccessTokens } from '../auth/access-token.ts';
import { authenticate, requireAuth } from '../auth/authenticate.ts';
import { HOUR, limitByIp } from '../rate-limit/rate-limit.ts';
import type { RateLimitStore } from '../rate-limit/store.ts';
import { orgAccess, requireOrgAccess, requireRole } from './org-access.ts';
import { toOrgDto } from './organisation.model.ts';
import {
  changeRole,
  createOrganisation,
  getOrganisation,
  listMembers,
  orgAuditLog,
  removeMember,
} from './orgs.service.ts';

export const CREATE_ORG_LIMIT = { name: 'create-org-ip', limit: 10, windowMs: HOUR };

export interface OrgsRouterDependencies {
  accessTokens: AccessTokens;
  rateLimitStore: RateLimitStore;
}

export function orgsRouter({ accessTokens, rateLimitStore }: OrgsRouterDependencies): Router {
  const router = Router();
  const signedIn = authenticate(accessTokens);
  // Changing who can do what is sensitive: a session signed out elsewhere must not do it
  // with its still-valid access token (ADR 0009).
  const activeSession = authenticate(accessTokens, { requireActiveSession: true });

  router.post(
    '/orgs',
    limitByIp(rateLimitStore, CREATE_ORG_LIMIT),
    activeSession,
    async (req, res) => {
      const { name } = createOrgRequestSchema.parse(req.body);
      const created = await createOrganisation(requireAuth(req).userId, name);
      res.status(201).json(created satisfies OrgResponse);
    },
  );

  // Everything under one org. The org router sees :orgId through mergeParams.
  const org = Router({ mergeParams: true });

  org.get('/', async (req, res) => {
    const { orgId, role } = requireOrgAccess(req);
    const found = await getOrganisation(orgId);
    res.json({ org: toOrgDto(found), role } satisfies OrgResponse);
  });

  org.get('/members', async (req, res) => {
    const { orgId } = requireOrgAccess(req);
    res.json({ members: await listMembers(orgId) } satisfies MembersResponse);
  });

  org.patch('/members/:userId', async (req, res) => {
    const { orgId, userId } = requireRole(req, 'owner');
    const { role } = changeRoleRequestSchema.parse(req.body);
    const member = await changeRole(orgId, userId, param(req.params.userId), role);
    res.json(member satisfies Member);
  });

  // Owners and admins remove others (with limits checked in the service); anyone leaves.
  org.delete('/members/:userId', async (req, res) => {
    const { orgId, userId } = requireOrgAccess(req);
    await removeMember(orgId, userId, param(req.params.userId));
    res.status(204).end();
  });

  org.get('/audit', async (req, res) => {
    const { orgId } = requireRole(req, 'owner', 'admin');
    const query = auditLogQuerySchema.parse(req.query);
    res.json((await orgAuditLog(orgId, query)) satisfies AuditLogResponse);
  });

  // Reads need a valid token; writes also an active session.
  const guard: RequestHandler = (req, res, next) =>
    (req.method === 'GET' ? signedIn : activeSession)(req, res, next);
  router.use('/orgs/:orgId', guard, orgAccess, org);

  return router;
}

/** Express 5 types params as string | string[]; named params are always one string. */
function param(value: string | string[] | undefined): string {
  return typeof value === 'string' ? value : '';
}

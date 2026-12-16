// HTTP layer for organisations. The organisation is always chosen by the URL
// (/orgs/:orgId/...), never by a header or server-side "current org" (M1 design note).
import {
  acceptInviteRequestSchema,
  auditLogQuerySchema,
  createInviteRequestSchema,
  type Invite,
  type InvitesResponse,
  changeRoleRequestSchema,
  createOrgRequestSchema,
  type AuditLogResponse,
  type Member,
  type MembersResponse,
  type OrgResponse,
  updateOrgRequestSchema,
} from '@stockroom/shared';
import { Router, type RequestHandler } from 'express';
import type { AccessTokens } from '../auth/access-token.ts';
import type { Jobs } from '../jobs/jobs.service.ts';
import { authenticate, requireAuth } from '../auth/authenticate.ts';
import { apiKeyRoutes } from '../api-keys/api-keys.routes.ts';
import { catalogueRoutes } from '../catalogue/catalogue.routes.ts';
import { importRoutes } from '../imports/imports.routes.ts';
import { liveRoutes } from '../live/live.routes.ts';
import type { LiveUpdates } from '../live/live-updates.ts';
import { ordersRoutes } from '../orders/orders.routes.ts';
import type { ObjectStorage } from '../../lib/storage.ts';
import type { PaymentProvider } from '../payments/provider.ts';
import type { SecretBox } from '../../lib/secret-box.ts';
import type { WebhookSender } from '../webhooks/sender.ts';
import { webhookRoutes } from '../webhooks/webhooks.routes.ts';
import { HOUR, limitByIp, MINUTE, type Policy } from '../rate-limit/rate-limit.ts';
import type { RateLimitStore } from '../rate-limit/store.ts';
import { acceptInvite, createInvite, listPendingInvites, revokeInvite } from './invites.service.ts';
import { orgAccess, requireOrgAccess, requireRole } from './org-access.ts';
import { toOrgDto } from './organisation.model.ts';
import {
  changeRole,
  createOrganisation,
  getOrganisation,
  listMembers,
  orgAuditLog,
  removeMember,
  updateOrganisation,
} from './orgs.service.ts';

export const CREATE_ORG_LIMIT = { name: 'create-org-ip', limit: 10, windowMs: HOUR };

export const INVITE_LIMITS = {
  create: { name: 'invite-ip', limit: 30, windowMs: HOUR },
  // Guessing a 256-bit token is hopeless; this only stops a client hammering the database.
  accept: { name: 'invite-accept-ip', limit: 30, windowMs: 10 * MINUTE },
} as const satisfies Record<string, Policy>;

export interface OrgsRouterDependencies {
  accessTokens: AccessTokens;
  rateLimitStore: RateLimitStore;
  jobs: Jobs;
  /** Product images (ADR 0018); null when storage isn't configured. */
  storage: ObjectStorage | null;
  /** Online payments (ADR 0019): cancelling an order closes its payment page first. */
  paymentProvider?: PaymentProvider | null;
  /** Encrypts webhook secrets (ADR 0026); null turns webhooks off. */
  secretBox?: SecretBox | null;
  webhookSender: WebhookSender;
  /** The live order feed (ADR 0025); null turns it off. */
  liveUpdates: LiveUpdates | null;
}

export function orgsRouter({
  accessTokens,
  rateLimitStore,
  jobs,
  storage,
  paymentProvider = null,
  secretBox = null,
  webhookSender,
  liveUpdates,
}: OrgsRouterDependencies): Router {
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
      const { name, currency } = createOrgRequestSchema.parse(req.body);
      const created = await createOrganisation(requireAuth(req).userId, name, currency);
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

  org.patch('/', async (req, res) => {
    const { orgId, userId, role } = requireRole(req, 'owner');
    const changes = updateOrgRequestSchema.parse(req.body);
    const updated = await updateOrganisation(orgId, userId, changes);
    res.json({ org: toOrgDto(updated), role } satisfies OrgResponse);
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

  org.post('/invites', limitByIp(rateLimitStore, INVITE_LIMITS.create), async (req, res) => {
    const access = requireRole(req, 'owner', 'admin');
    const input = createInviteRequestSchema.parse(req.body);
    res.status(201).json((await createInvite(access, input, jobs)) satisfies Invite);
  });

  org.get('/invites', async (req, res) => {
    const { orgId } = requireRole(req, 'owner', 'admin');
    res.json({ invites: await listPendingInvites(orgId) } satisfies InvitesResponse);
  });

  org.delete('/invites/:inviteId', async (req, res) => {
    const access = requireRole(req, 'owner', 'admin');
    await revokeInvite(access, param(req.params.inviteId));
    res.status(204).end();
  });

  // Products, variants and stock (M2).
  catalogueRoutes(org, storage);
  // Staff orders (M2).
  ordersRoutes(org, paymentProvider);
  // Catalogue imports from CSV files (M4).
  importRoutes(org, rateLimitStore, { storage, jobs });
  // Outgoing webhooks (M4).
  webhookRoutes(org, rateLimitStore, { jobs, sender: webhookSender, secretBox });
  // Keys for the public API (M5).
  apiKeyRoutes(org, rateLimitStore);
  // Live updates (M4).
  liveRoutes(org, liveUpdates);

  // Not under /orgs/:orgId: the invitee isn't a member yet, and the token says which org.
  router.post(
    '/invites/accept',
    limitByIp(rateLimitStore, INVITE_LIMITS.accept),
    activeSession,
    async (req, res) => {
      const { token } = acceptInviteRequestSchema.parse(req.body);
      res.json((await acceptInvite(requireAuth(req).userId, token)) satisfies OrgResponse);
    },
  );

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

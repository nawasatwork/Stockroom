// The gate in front of every /orgs/:orgId route (ADR 0012).
//
// 1. Loads the caller's membership in the org from the URL.
// 2. Not a member, or no such org: 404. Outsiders can't even tell the org exists.
// 3. Runs the rest of the request inside the tenant context for that org, which is what
//    the tenantScoped plugin checks every query against.
import type { Request, RequestHandler } from 'express';
import type { Role } from '@stockroom/shared';
import type { Types } from 'mongoose';
import { notFoundError } from '../../lib/errors.ts';
import { enterTenant } from '../../lib/tenant-context.ts';
import { requireAuth } from '../auth/authenticate.ts';
import { findMembership, forbidden } from './orgs.service.ts';

export interface OrgAccess {
  orgId: Types.ObjectId;
  userId: string;
  role: Role;
}

const accessByRequest = new WeakMap<Request, OrgAccess>();

/** Must run after authenticate(), on a route with an :orgId parameter. */
export const orgAccess: RequestHandler = async (req, _res, next) => {
  const { userId } = requireAuth(req);
  const orgId = typeof req.params.orgId === 'string' ? req.params.orgId : '';
  const membership = await findMembership(orgId, userId);
  if (membership === null) throw notFoundError('No such organisation.');

  accessByRequest.set(req, { orgId: membership.orgId, userId, role: membership.role });
  // next() runs the remaining handlers synchronously from here, so they and everything
  // they await stay inside this tenant context.
  enterTenant(membership.orgId, next);
};

/** The caller's access on a route behind orgAccess. */
export function requireOrgAccess(req: Request): OrgAccess {
  const access = accessByRequest.get(req);
  if (access === undefined) throw new Error('requireOrgAccess() used without orgAccess');
  return access;
}

/** 403 unless the caller has one of the roles. They're a member, so 403, not 404. */
export function requireRole(req: Request, ...roles: Role[]): OrgAccess {
  const access = requireOrgAccess(req);
  if (!roles.includes(access.role)) {
    throw forbidden(`This needs the ${roles.join(' or ')} role.`);
  }
  return access;
}

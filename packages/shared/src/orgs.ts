// Organisations (tenants), memberships, roles and the organisation audit log (M1).
import { z } from 'zod';

/** What a member may do is decided by their role (M1 design note, "Roles"). */
export const roleSchema = z.enum(['owner', 'admin', 'staff']);
export type Role = z.infer<typeof roleSchema>;

export const createOrgRequestSchema = z.object({ name: z.string().trim().min(1).max(100) });
export type CreateOrgRequest = z.infer<typeof createOrgRequestSchema>;

export const orgSchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  createdAt: z.iso.datetime(),
});
export type Org = z.infer<typeof orgSchema>;

/** An organisation as seen by one of its members: the org plus their role in it. */
export const membershipSchema = z.object({ org: orgSchema, role: roleSchema });
export type Membership = z.infer<typeof membershipSchema>;

export const orgResponseSchema = membershipSchema;
export type OrgResponse = z.infer<typeof orgResponseSchema>;

export const memberSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  role: roleSchema,
  joinedAt: z.iso.datetime(),
});
export type Member = z.infer<typeof memberSchema>;

export const membersResponseSchema = z.object({ members: z.array(memberSchema) });
export type MembersResponse = z.infer<typeof membersResponseSchema>;

export const changeRoleRequestSchema = z.object({ role: roleSchema });
export type ChangeRoleRequest = z.infer<typeof changeRoleRequestSchema>;

export const auditEventSchema = z.object({
  id: z.string(),
  action: z.string(),
  /** Who did it; null when unknown or the user no longer exists. */
  actor: z.object({ id: z.string(), name: z.string(), email: z.string() }).nullable(),
  targetType: z.string().nullable(),
  targetId: z.string().nullable(),
  meta: z.record(z.string(), z.unknown()),
  ip: z.string(),
  at: z.iso.datetime(),
});
export type AuditEvent = z.infer<typeof auditEventSchema>;

/** Newest first. Pass `nextCursor` back as `before` for the next page; null on the last. */
export const auditLogQuerySchema = z.object({
  before: z
    .string()
    .regex(/^[0-9a-f]{24}$/, 'Must be a cursor from a previous page')
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type AuditLogQuery = z.infer<typeof auditLogQuerySchema>;

export const auditLogResponseSchema = z.object({
  events: z.array(auditEventSchema),
  nextCursor: z.string().nullable(),
});
export type AuditLogResponse = z.infer<typeof auditLogResponseSchema>;

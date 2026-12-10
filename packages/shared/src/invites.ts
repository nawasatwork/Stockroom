// Invitations to join an organisation (M1 design note, "Invites").
import { z } from 'zod';
import { emailLinkTokenSchema, emailSchema } from './auth.ts';

/** Nobody is invited straight in as owner: ownership is given by promotion. */
export const inviteRoleSchema = z.enum(['admin', 'staff']);
export type InviteRole = z.infer<typeof inviteRoleSchema>;

export const createInviteRequestSchema = z.object({ email: emailSchema, role: inviteRoleSchema });
export type CreateInviteRequest = z.infer<typeof createInviteRequestSchema>;

export const inviteSchema = z.object({
  id: z.string(),
  email: z.string(),
  role: inviteRoleSchema,
  /** Who sent it; null if that user no longer exists. */
  invitedBy: z.object({ id: z.string(), name: z.string() }).nullable(),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});
export type Invite = z.infer<typeof inviteSchema>;

export const invitesResponseSchema = z.object({ invites: z.array(inviteSchema) });
export type InvitesResponse = z.infer<typeof invitesResponseSchema>;

export const acceptInviteRequestSchema = z.object({ token: emailLinkTokenSchema });
export type AcceptInviteRequest = z.infer<typeof acceptInviteRequestSchema>;

// Demo data for showing Stockroom to people: one shop with an owner, an admin and a staff
// member, all with verified email, plus a pending invite and a little audit history.
//
// Production email only reaches the project owner's inbox (no domain of our own), so a
// visitor who signs up can't verify and can't create a shop. These accounts can.
// The logins are private (decided in PR 11): shared public logins would show every
// visitor's IP on the Devices page. A public, read-only demo is planned for M5.
//
// Running it again resets the demo: same accounts, fresh shop, everyone signed out.
import type { Role } from '@stockroom/shared';
import { Types } from 'mongoose';
import { settleBackgroundTasks } from '../lib/background.ts';
import { withTenant } from '../lib/tenant-context.ts';
import { AuditEventModel } from '../modules/audit/audit.model.ts';
import type { AccountEmails } from '../modules/auth/account-emails.ts';
import { EmailTokenModel } from '../modules/auth/email-token.model.ts';
import { hashPassword } from '../modules/auth/password.ts';
import { SessionModel } from '../modules/auth/session.model.ts';
import { InviteModel } from '../modules/orgs/invite.model.ts';
import { acceptInvite, createInvite, revokeInvite } from '../modules/orgs/invites.service.ts';
import { MembershipModel } from '../modules/orgs/membership.model.ts';
import { OrganisationModel } from '../modules/orgs/organisation.model.ts';
import { createOrganisation } from '../modules/orgs/orgs.service.ts';
import { UserModel } from '../modules/users/user.model.ts';

export const DEMO_ORG_NAME = 'Demo Shop';

/** `.example` is reserved (RFC 2606): these addresses can never belong to anyone. */
export const DEMO_PEOPLE = [
  { name: 'Olivia Owner', email: 'owner@stockroom-demo.example', role: 'owner' },
  { name: 'Adam Admin', email: 'admin@stockroom-demo.example', role: 'admin' },
  { name: 'Sam Staff', email: 'staff@stockroom-demo.example', role: 'staff' },
] as const satisfies readonly { name: string; email: string; role: Role }[];

export const DEMO_PENDING_INVITE = 'new.hire@stockroom-demo.example';
const DEMO_REVOKED_INVITE = 'contractor@stockroom-demo.example';

export interface DemoSummary {
  orgId: string;
  accounts: { email: string; role: Role }[];
  pendingInvite: string;
}

/**
 * Creates or resets the demo. `password` is used for all three accounts; it is never
 * stored anywhere but as an Argon2id hash, and never printed.
 */
export async function seedDemo(password: string): Promise<DemoSummary> {
  const passwordHash = await hashPassword(password);

  // 1. The accounts: created or reset, verified, signed out everywhere.
  const users = [];
  for (const person of DEMO_PEOPLE) {
    const user = await UserModel.findOneAndUpdate(
      { email: person.email },
      { $set: { name: person.name, passwordHash, emailVerifiedAt: new Date() } },
      { upsert: true, returnDocument: 'after' },
    );
    users.push(user);
  }
  const userIds = users.map((user) => user._id);
  await SessionModel.deleteMany({ userId: { $in: userIds } });
  await EmailTokenModel.deleteMany({ userId: { $in: userIds } });

  // 2. Remove the previous demo shop and everything in it.
  const [owner, admin, staff] = users;
  if (owner === undefined || admin === undefined || staff === undefined) {
    throw new Error('Demo accounts were not created');
  }
  for (const org of await OrganisationModel.find({ createdBy: owner._id })) {
    await withTenant(org._id, async () => {
      await MembershipModel.deleteMany({ orgId: org._id });
      await InviteModel.deleteMany({ orgId: org._id });
    });
    await AuditEventModel.deleteMany({ orgId: org._id });
    await OrganisationModel.deleteOne({ _id: org._id });
  }

  // 3. A fresh shop, built through the same services the API uses, so the audit log
  //    reads exactly as it would after real use.
  const { org } = await createOrganisation(owner._id.toString(), DEMO_ORG_NAME);
  const orgId = new Types.ObjectId(org.id);
  const asOwner = { orgId, userId: owner._id.toString(), role: 'owner' as const };
  const invites = inviteCatcher();

  for (const [user, role] of [
    [admin, 'admin'],
    [staff, 'staff'],
  ] as const) {
    await withTenant(orgId, () => createInvite(asOwner, { email: user.email, role }, invites));
    await acceptInvite(user._id.toString(), await invites.tokenFor(user.email));
  }
  await withTenant(orgId, async () => {
    await createInvite(asOwner, { email: DEMO_PENDING_INVITE, role: 'staff' }, invites);
    const revoked = await createInvite(
      asOwner,
      { email: DEMO_REVOKED_INVITE, role: 'staff' },
      invites,
    );
    await revokeInvite(asOwner, revoked.id);
  });
  await settleBackgroundTasks();

  return {
    orgId: org.id,
    accounts: DEMO_PEOPLE.map(({ email, role }) => ({ email, role })),
    pendingInvite: DEMO_PENDING_INVITE,
  };
}

/** Stands in for the mailer: keeps each invite's token instead of emailing it. */
function inviteCatcher(): AccountEmails & { tokenFor(email: string): Promise<string> } {
  const tokens = new Map<string, string>();
  const noEmail = () => Promise.reject(new Error('The demo seed sends no account emails'));
  return {
    verification: noEmail,
    passwordReset: noEmail,
    signUpAttempt: noEmail,
    passwordChanged: noEmail,
    invite(to, { token }) {
      tokens.set(to, token);
      return Promise.resolve();
    },
    async tokenFor(email) {
      // The invite email goes out after the "response" (ADR 0014): wait for it.
      await settleBackgroundTasks();
      const token = tokens.get(email);
      if (token === undefined) throw new Error(`No invite was sent to ${email}`);
      return token;
    },
  };
}

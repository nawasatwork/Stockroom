// Demo data for showing Stockroom to people: one shop, open to customers, with an owner, an
// admin and a staff member (all with verified email), a pending invite, sample products
// and a week of sample orders (demo-shop.ts).
//
// Two ways in:
// - The public demo (ADR 0030): "Look around the demo" signs a visitor in, read-only, as
//   the shared visitor account, an admin with no usable password.
// - The three private accounts, with DEMO_PASSWORD, for showing changes by hand. Private
//   (decided in PR 11): shared public logins would show every visitor's IP on the Devices
//   page, and let them change or ruin the demo.
//
// Running it again rebuilds the demo: same accounts, a fresh shop, everyone signed out.
// The nightly reset (demo-shop.ts) only refills the shop's products and orders.
import { randomBytes } from 'node:crypto';
import type { Role } from '@stockroom/shared';
import { Types } from 'mongoose';
import { settleBackgroundTasks } from '../lib/background.ts';
import { withTenant } from '../lib/tenant-context.ts';
import { AuditEventModel } from '../modules/audit/audit.model.ts';
import type { Jobs } from '../modules/jobs/jobs.service.ts';
import { issueInviteToken } from '../modules/orgs/invite-token.service.ts';
import { EmailTokenModel } from '../modules/auth/email-token.model.ts';
import { hashPassword } from '../modules/auth/password.ts';
import { SessionModel } from '../modules/auth/session.model.ts';
import { InviteModel } from '../modules/orgs/invite.model.ts';
import { acceptInvite, createInvite, revokeInvite } from '../modules/orgs/invites.service.ts';
import { MembershipModel } from '../modules/orgs/membership.model.ts';
import { OrganisationModel } from '../modules/orgs/organisation.model.ts';
import { createOrganisation, updateOrganisation } from '../modules/orgs/orgs.service.ts';
import { UserModel } from '../modules/users/user.model.ts';
import { clearShopData, fillDemoShop } from './demo-shop.ts';
import { DEMO_ORG_NAME, DEMO_PEOPLE, DEMO_PENDING_INVITE, DEMO_VISITOR } from './demo.ts';

export { DEMO_ORG_NAME, DEMO_PEOPLE, DEMO_PENDING_INVITE, DEMO_VISITOR };

const DEMO_REVOKED_INVITE = 'contractor@stockroom-demo.example';

export interface DemoSummary {
  orgId: string;
  slug: string;
  accounts: { email: string; role: Role }[];
  pendingInvite: string;
  products: number;
  orders: number;
}

/**
 * Creates or resets the demo. `password` is used for all three accounts; it is never
 * stored anywhere but as an Argon2id hash, and never printed.
 */
export async function seedDemo(password: string, now = new Date()): Promise<DemoSummary> {
  const passwordHash = await hashPassword(password);
  // A password nobody knows, not even this script: it is never kept (ADR 0030).
  const visitorHash = await hashPassword(randomBytes(32).toString('base64url'));

  // 1. The accounts: created or reset, verified, signed out everywhere.
  const users = [];
  for (const person of [...DEMO_PEOPLE, DEMO_VISITOR]) {
    const hash = person === DEMO_VISITOR ? visitorHash : passwordHash;
    const user = await UserModel.findOneAndUpdate(
      { email: person.email },
      { $set: { name: person.name, passwordHash: hash, emailVerifiedAt: new Date() } },
      { upsert: true, returnDocument: 'after' },
    );
    users.push(user);
  }
  const userIds = users.map((user) => user._id);
  await SessionModel.deleteMany({ userId: { $in: userIds } });
  await EmailTokenModel.deleteMany({ userId: { $in: userIds } });

  // 2. Remove the previous demo shop and everything in it.
  const [owner, admin, staff, visitor] = users;
  if (owner === undefined || admin === undefined || staff === undefined || visitor === undefined) {
    throw new Error('Demo accounts were not created');
  }
  const previous = await OrganisationModel.find({
    $or: [{ createdBy: owner._id }, { demo: true }],
  });
  for (const org of previous) {
    await clearShopData(org._id, now);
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
  const asTenant = <T>(fn: () => Promise<T>) => withTenant(orgId, fn);

  for (const [user, role] of [
    [admin, 'admin'],
    [staff, 'staff'],
    [visitor, DEMO_VISITOR.role],
  ] as const) {
    const invite = await asTenant(() => createInvite(asOwner, { email: user.email, role }, noJobs));
    // What the email job would do, without the email.
    const issued = await asTenant(() => issueInviteToken(orgId, invite.id));
    if (issued === null) throw new Error(`No pending invite for ${user.email}`);
    await acceptInvite(user._id.toString(), issued.token);
  }
  await asTenant(async () => {
    await createInvite(asOwner, { email: DEMO_PENDING_INVITE, role: 'staff' }, noJobs);
    const revoked = await createInvite(
      asOwner,
      { email: DEMO_REVOKED_INVITE, role: 'staff' },
      noJobs,
    );
    await revokeInvite(asOwner, revoked.id);
  });

  // 4. Open to customers, marked as the public demo, and filled.
  await updateOrganisation(orgId, owner._id.toString(), { shopOpen: true });
  await OrganisationModel.updateOne({ _id: orgId }, { $set: { demo: true, demoResetAt: now } });
  const filled = await fillDemoShop(
    orgId,
    { owner: owner._id.toString(), admin: admin._id.toString(), staff: staff._id.toString() },
    now,
  );
  await settleBackgroundTasks();

  return {
    orgId: org.id,
    slug: org.slug,
    accounts: DEMO_PEOPLE.map(({ email, role }) => ({ email, role })),
    pendingInvite: DEMO_PENDING_INVITE,
    ...filled,
  };
}

/** The demo sends no emails, so nothing is written for a worker to find. */
const noJobs: Jobs = {
  create: () => Promise.resolve({ id: '', runAt: new Date() }),
  ring: () => undefined,
  add: () => Promise.reject(new Error('The demo seed sends no account emails')),
  ringByKey: () => Promise.resolve(),
};

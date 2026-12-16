// Every page under /orgs/:orgId. The URL chooses the organisation, as in the API, so a
// page can be bookmarked and shared (M1 design note).
import type { MeResponse, Org, Role } from '@stockroom/shared';
import { orgResponseSchema } from '@stockroom/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, NavLink, Outlet, useMatch, useOutletContext, useParams } from 'react-router';
import { useSignedIn } from '../../components/require-auth.tsx';
import { ErrorNotice, Loading, Notice } from '../../components/ui.tsx';
import { api, ApiError } from '../../lib/api.ts';
import type { LiveStatus } from '../../lib/live-stream.ts';
import { useLiveOrders } from '../../lib/use-live-orders.ts';

export interface OrgContext {
  org: Org;
  role: Role;
  me: MeResponse;
  /** Whether the order pages keep themselves up to date (ADR 0025). */
  live: LiveStatus;
}

export const orgQueryKey = (orgId: string) => ['org', orgId] as const;

export function OrgLayout() {
  const { orgId = '' } = useParams();
  const me = useSignedIn();
  const org = useQuery({
    queryKey: orgQueryKey(orgId),
    queryFn: () =>
      api('GET', `/api/orgs/${encodeURIComponent(orgId)}`, { schema: orgResponseSchema }),
    retry: false,
  });
  // Here rather than on the pages, so going from the list to an order keeps the stream.
  // Only on those pages: an open stream costs compute.
  const onOrders = useMatch('/orgs/:orgId/orders/*') !== null;
  const live = useLiveOrders({
    orgId,
    userId: me.user.id,
    enabled: onOrders && org.isSuccess,
  });

  if (org.isPending) return <Loading />;
  if (org.isError) {
    // 404 for outsiders and for orgs that don't exist alike: the API won't say which.
    return org.error instanceof ApiError && org.error.status === 404 ? (
      <Notice tone="warning">
        This organisation doesn't exist, or you're not a member of it.{' '}
        <Link className="font-medium underline" to="/">
          Go to your organisations
        </Link>
      </Notice>
    ) : (
      <ErrorNotice error={org.error} />
    );
  }

  const { role } = org.data;
  const tabs = [
    { to: 'products', label: 'Products', show: true },
    { to: 'orders', label: 'Orders', show: true },
    { to: 'members', label: 'Members', show: true },
    { to: 'invites', label: 'Invites', show: role !== 'staff' },
    { to: 'webhooks', label: 'Webhooks', show: role !== 'staff' },
    { to: 'api-keys', label: 'API keys', show: role !== 'staff' },
    { to: 'audit', label: 'Audit log', show: role !== 'staff' },
    { to: 'settings', label: 'Settings', show: role === 'owner' },
  ];
  return (
    <section>
      <div className="mb-6">
        <p className="text-sm text-slate-500">Organisation</p>
        <h1 className="text-2xl font-semibold tracking-tight">{org.data.org.name}</h1>
        <p className="mt-1 text-sm text-slate-600">
          You are {role === 'admin' ? 'an' : 'the'} <strong>{role}</strong>
          {role === 'staff' ? ' (staff member)' : ''}.
        </p>
      </div>
      <nav className="mb-6 flex flex-wrap gap-x-1 border-b border-slate-200">
        {tabs
          .filter((tab) => tab.show)
          .map((tab) => (
            <NavLink
              key={tab.to}
              to={tab.to}
              className={({ isActive }) =>
                `-mb-px border-b-2 px-4 py-2 text-sm font-medium ${
                  isActive
                    ? 'border-indigo-600 text-indigo-700'
                    : 'border-transparent text-slate-600 hover:text-slate-900'
                }`
              }
            >
              {tab.label}
            </NavLink>
          ))}
      </nav>
      <Outlet context={{ org: org.data.org, role, me, live } satisfies OrgContext} />
    </section>
  );
}

export function useOrg(): OrgContext {
  return useOutletContext<OrgContext>();
}

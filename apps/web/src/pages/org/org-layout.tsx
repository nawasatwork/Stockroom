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
  const listPage = useMatch('/orgs/:orgId/:section');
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
  const groups = menuFor(role);
  // A list page ("orders") gets its title here; a page inside one ("orders/123") has its own.
  const section = groups
    .flatMap((group) => group.items)
    .find((item) => item.to === listPage?.params.section);
  return (
    <div className="flex flex-col gap-6 md:flex-row md:items-start">
      <aside className="md:sticky md:top-6 md:w-56 md:shrink-0">
        <div className="mb-3 flex items-center gap-3 px-2">
          <span
            aria-hidden="true"
            className="flex size-9 shrink-0 items-center justify-center rounded-control bg-brand-700 text-base font-bold text-white"
          >
            {initial(org.data.org.name)}
          </span>
          <div className="min-w-0">
            <h1 className="truncate text-base font-semibold" title={org.data.org.name}>
              {org.data.org.name}
            </h1>
            <p className="text-xs text-slate-600">
              You are {role === 'admin' ? 'an' : 'the'} {role}
            </p>
          </div>
        </div>
        {/* On a phone the menu is rows of links that wrap; from md up, a column. */}
        <nav aria-label="Shop" className="flex flex-wrap gap-1 md:flex-col md:gap-0.5">
          {groups.map((group) => (
            <div key={group.name} className="contents">
              {group.name !== '' && (
                <p className="hidden px-3 pt-4 pb-1 text-xs font-semibold tracking-wide text-slate-600 uppercase md:block">
                  {group.name}
                </p>
              )}
              {group.items.map((item) => (
                <NavLink
                  key={item.to}
                  to={item.to}
                  className={({ isActive }) =>
                    `rounded-control px-3 py-2 text-sm ${
                      isActive
                        ? 'bg-brand-50 font-semibold text-brand-900'
                        : 'text-slate-700 hover:bg-slate-100 hover:text-slate-900'
                    }`
                  }
                >
                  {item.label}
                </NavLink>
              ))}
            </div>
          ))}
        </nav>
      </aside>
      <section className="min-w-0 flex-1">
        {section !== undefined && (
          <h2 className="mb-5 text-2xl font-semibold tracking-tight">{section.label}</h2>
        )}
        <Outlet context={{ org: org.data.org, role, me, live } satisfies OrgContext} />
      </section>
    </div>
  );
}

interface MenuItem {
  to: string;
  label: string;
}

interface MenuGroup {
  /** Shown above the group from md up; the first group has none. */
  name: string;
  items: MenuItem[];
}

/** The menu, in groups, with only what this role may open (the API checks it again). */
export function menuFor(role: Role): MenuGroup[] {
  const manager = role !== 'staff';
  const groups: MenuGroup[] = [
    {
      name: '',
      items: [
        { to: 'products', label: 'Products' },
        { to: 'orders', label: 'Orders' },
        { to: 'members', label: 'Members' },
        ...(manager ? [{ to: 'invites', label: 'Invites' }] : []),
      ],
    },
    {
      name: 'Developers',
      items: manager
        ? [
            { to: 'webhooks', label: 'Webhooks' },
            { to: 'api-keys', label: 'API keys' },
          ]
        : [],
    },
    {
      name: 'Shop',
      items: [
        ...(manager ? [{ to: 'audit', label: 'Audit log' }] : []),
        ...(role === 'owner' ? [{ to: 'settings', label: 'Settings' }] : []),
      ],
    },
  ];
  return groups.filter((group) => group.items.length > 0);
}

/** The first letter of the shop's name, for its square. */
function initial(name: string): string {
  return Array.from(name.trim())[0]?.toUpperCase() ?? '?';
}

export function useOrg(): OrgContext {
  return useOutletContext<OrgContext>();
}

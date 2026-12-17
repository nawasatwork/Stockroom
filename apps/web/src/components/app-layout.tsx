import type { MeResponse } from '@stockroom/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, NavLink, Outlet, useMatch, useNavigate } from 'react-router';
import { api } from '../lib/api.ts';
import { switchUser, useMe } from '../lib/auth.ts';
import { TEXT_LINK } from './ui.tsx';

export function AppLayout() {
  // A shop's pages have a side menu and wide tables, so they get the full width.
  const wide = useMatch('/orgs/:orgId/*') !== null;
  const width = wide ? 'max-w-7xl' : 'max-w-5xl';
  const me = useMe();
  return (
    <div className="min-h-screen">
      <header className="border-b border-slate-200 bg-white">
        <div
          className={`mx-auto flex ${width} items-center justify-between gap-4 px-4 py-3 sm:px-6`}
        >
          <Link to="/" className="flex items-center gap-2 text-base font-semibold tracking-tight">
            <span
              aria-hidden="true"
              className="flex size-7 items-center justify-center rounded-control bg-brand-900 text-sm font-bold text-white"
            >
              S
            </span>
            Stockroom
          </Link>
          <UserMenu />
        </div>
      </header>
      {me.data?.demo === true && <DemoBanner me={me.data} width={width} />}
      <main className={`mx-auto ${width} px-4 py-8 sm:px-6`}>
        <Outlet />
      </main>
    </div>
  );
}

function UserMenu() {
  const me = useMe();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const signOut = useMutation({
    mutationFn: () => api('POST', '/api/auth/logout'),
    onSettled: () => {
      // A demo visitor goes back to the front page, loaded afresh, which forgets everything
      // too. (Forgetting the user first would let the page's own "sign in to see this"
      // redirect race this one.)
      if (me.data?.demo === true) {
        window.location.replace('/');
        return;
      }
      // Even if the request failed, forget everything this user could see.
      switchUser(queryClient, null);
      void navigate('/sign-in', { replace: true });
    },
  });

  if (!me.data) {
    return me.data === null ? (
      <nav className="flex gap-4 text-sm">
        <NavLink to="/sign-in" className="text-slate-700 hover:text-slate-900">
          Sign in
        </NavLink>
        <NavLink to="/sign-up" className="font-medium text-brand-700">
          Create account
        </NavLink>
      </nav>
    ) : null;
  }
  return (
    <nav className="flex items-center gap-4 text-sm">
      <span className="hidden text-slate-600 sm:inline">{me.data.user.name}</span>
      {/* Every visitor shares the demo account: its devices are the other visitors. */}
      {!me.data.demo && (
        <NavLink to="/account/sessions" className="text-slate-700 hover:text-slate-900">
          Devices
        </NavLink>
      )}
      <button
        type="button"
        className="text-slate-700 hover:text-slate-900 disabled:opacity-50"
        disabled={signOut.isPending}
        onClick={() => {
          signOut.mutate();
        }}
      >
        {me.data.demo ? 'Leave the demo' : 'Sign out'}
      </button>
    </nav>
  );
}

/** Says what the demo is, on every page of it (ADR 0030). */
function DemoBanner({ me, width }: { me: MeResponse; width: string }) {
  const shop = me.memberships[0]?.org;
  return (
    <section aria-label="About the demo" className="border-b border-brand-200 bg-brand-50">
      <div className={`mx-auto ${width} px-4 py-3 text-sm text-brand-900 sm:px-6`}>
        <strong className="font-semibold">You&apos;re looking around the demo.</strong> You can open
        everything, but not change it, and customers&apos; names are hidden.
        {shop !== undefined && shop.shopOpen && (
          <>
            {' '}
            Buy something in{' '}
            <a className={TEXT_LINK} href={`/shop/${shop.slug}`} target="_blank" rel="noreferrer">
              the demo shop (opens a new tab)
            </a>{' '}
            and watch it arrive under Orders.
          </>
        )}{' '}
        <Link className={TEXT_LINK} to="/sign-up">
          Create your own account
        </Link>{' '}
        to try it for real.
      </div>
    </section>
  );
}

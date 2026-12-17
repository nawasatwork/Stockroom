import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, NavLink, Outlet, useMatch, useNavigate } from 'react-router';
import { api } from '../lib/api.ts';
import { switchUser, useMe } from '../lib/auth.ts';

export function AppLayout() {
  // A shop's pages have a side menu and wide tables, so they get the full width.
  const wide = useMatch('/orgs/:orgId/*') !== null;
  const width = wide ? 'max-w-7xl' : 'max-w-5xl';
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
      <NavLink to="/account/sessions" className="text-slate-700 hover:text-slate-900">
        Devices
      </NavLink>
      <button
        type="button"
        className="text-slate-700 hover:text-slate-900 disabled:opacity-50"
        disabled={signOut.isPending}
        onClick={() => {
          signOut.mutate();
        }}
      >
        Sign out
      </button>
    </nav>
  );
}

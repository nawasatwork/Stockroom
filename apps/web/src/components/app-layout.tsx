import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, NavLink, Outlet, useNavigate } from 'react-router';
import { api } from '../lib/api.ts';
import { useMe } from '../lib/auth.ts';

export function AppLayout() {
  return (
    <div className="min-h-screen">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-6 py-4">
          <Link to="/" className="text-lg font-semibold tracking-tight">
            Stockroom
          </Link>
          <UserMenu />
        </div>
      </header>
      <main className="mx-auto max-w-5xl px-6 py-10">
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
      queryClient.clear();
      queryClient.setQueryData(['me'], null);
      void navigate('/sign-in', { replace: true });
    },
  });

  if (!me.data) {
    return me.data === null ? (
      <nav className="flex gap-4 text-sm">
        <NavLink to="/sign-in" className="text-slate-700 hover:text-slate-900">
          Sign in
        </NavLink>
        <NavLink to="/sign-up" className="font-medium text-indigo-600">
          Create account
        </NavLink>
      </nav>
    ) : null;
  }
  return (
    <nav className="flex items-center gap-4 text-sm">
      <span className="hidden text-slate-500 sm:inline">{me.data.user.name}</span>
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

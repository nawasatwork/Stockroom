import type { MeResponse } from '@stockroom/shared';
import { Navigate, Outlet, useLocation, useOutletContext } from 'react-router';
import { useMe } from '../lib/auth.ts';
import { ErrorNotice, Loading } from './ui.tsx';

/**
 * Wraps pages that need a signed-in user. Signed out: go to sign-in, and come back here
 * afterwards. This only spares people a broken page: the API checks every request anyway.
 */
export function RequireAuth() {
  const me = useMe();
  const location = useLocation();
  if (me.isPending) return <Loading />;
  if (me.isError) return <ErrorNotice error={me.error} />;
  if (me.data === null) {
    const next = encodeURIComponent(location.pathname + location.search);
    return <Navigate to={`/sign-in?next=${next}`} replace />;
  }
  return <Outlet context={me.data satisfies MeResponse} />;
}

/** The signed-in user, on a page inside <RequireAuth>. */
export function useSignedIn(): MeResponse {
  return useOutletContext<MeResponse>();
}

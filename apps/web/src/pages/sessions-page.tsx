// "Where you're signed in": every device with an active session (ADR 0009).
import {
  revokeOtherSessionsResponseSchema,
  sessionsResponseSchema,
  type Session,
} from '@stockroom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Card, ErrorNotice, Loading, Notice, PageTitle } from '../components/ui.tsx';
import { api } from '../lib/api.ts';

const SESSIONS_KEY = ['me', 'sessions'] as const;

export function SessionsPage() {
  const queryClient = useQueryClient();
  const sessions = useQuery({
    queryKey: SESSIONS_KEY,
    queryFn: () => api('GET', '/api/me/sessions', { schema: sessionsResponseSchema }),
  });
  const refetch = () => queryClient.invalidateQueries({ queryKey: SESSIONS_KEY });

  const revokeOthers = useMutation({
    mutationFn: () =>
      api('POST', '/api/me/sessions/revoke-others', { schema: revokeOtherSessionsResponseSchema }),
    onSuccess: refetch,
  });
  const revokeOne = useMutation({
    mutationFn: (id: string) => api('DELETE', `/api/me/sessions/${encodeURIComponent(id)}`),
    onSuccess: refetch,
  });

  return (
    <section className="space-y-6">
      <PageTitle subtitle="Every browser or device signed in to your account.">
        Where you're signed in
      </PageTitle>
      {sessions.isPending && <Loading />}
      <ErrorNotice error={sessions.error ?? revokeOne.error ?? revokeOthers.error} />
      {revokeOthers.isSuccess && (
        <Notice tone="success">
          Signed out {revokeOthers.data.revoked} other{' '}
          {revokeOthers.data.revoked === 1 ? 'session' : 'sessions'}.
        </Notice>
      )}
      {sessions.data && (
        <>
          <ul className="divide-y divide-slate-200 rounded-panel border border-slate-200 bg-white shadow-panel">
            {sessions.data.sessions.map((session) => (
              <SessionRow
                key={session.id}
                session={session}
                busy={revokeOne.isPending}
                onRevoke={() => {
                  revokeOne.mutate(session.id);
                }}
              />
            ))}
          </ul>
          {sessions.data.sessions.length > 1 && (
            <Card className="flex items-center justify-between gap-4">
              <p className="text-sm text-slate-600">
                Don't recognise a device? Sign it out, then change your password.
              </p>
              <Button
                tone="danger"
                disabled={revokeOthers.isPending}
                onClick={() => {
                  revokeOthers.mutate();
                }}
              >
                Sign out all other devices
              </Button>
            </Card>
          )}
        </>
      )}
    </section>
  );
}

function SessionRow({
  session,
  busy,
  onRevoke,
}: {
  session: Session;
  busy: boolean;
  onRevoke: () => void;
}) {
  return (
    <li className="flex items-center justify-between gap-4 px-6 py-4">
      <div className="min-w-0">
        <p className="truncate font-medium">
          {describeDevice(session.userAgent)}
          {session.current && (
            <span className="ml-2 rounded bg-emerald-100 px-2 py-0.5 text-xs text-emerald-800">
              This device
            </span>
          )}
        </p>
        <p className="text-sm text-slate-600">
          {session.ip} · signed in {formatDate(session.createdAt)} · last active{' '}
          {formatDate(session.lastUsedAt)}
        </p>
      </div>
      {!session.current && (
        <Button tone="secondary" disabled={busy} onClick={onRevoke}>
          Sign out
        </Button>
      )}
    </li>
  );
}

/** "Chrome on Windows" from a user-agent string; good enough to recognise a device. */
export function describeDevice(userAgent: string): string {
  const browser =
    [
      ['Edg/', 'Edge'],
      ['Firefox/', 'Firefox'],
      ['Chrome/', 'Chrome'],
      ['Safari/', 'Safari'],
    ].find(([marker]) => marker !== undefined && userAgent.includes(marker))?.[1] ?? 'Browser';
  const os =
    [
      ['Windows', 'Windows'],
      ['Android', 'Android'],
      ['iPhone', 'iPhone'],
      ['iPad', 'iPad'],
      ['Mac OS', 'macOS'],
      ['Linux', 'Linux'],
    ].find(([marker]) => marker !== undefined && userAgent.includes(marker))?.[1] ??
    'unknown system';
  return userAgent === '' ? 'Unknown device' : `${browser} on ${os}`;
}

export function formatDate(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

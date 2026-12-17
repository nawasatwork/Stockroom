import {
  createInviteRequestSchema,
  inviteSchema,
  invitesResponseSchema,
  type CreateInviteRequest,
} from '@stockroom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type SubmitEvent } from 'react';
import {
  Button,
  Card,
  DemoEmailNotice,
  ErrorNotice,
  Field,
  Loading,
  Notice,
} from '../../components/ui.tsx';
import { api } from '../../lib/api.ts';
import { fieldErrors } from '../../lib/api-error.ts';
import { readForm } from '../../lib/form.ts';
import { formatDate } from '../sessions-page.tsx';
import { useOrg } from './org-layout.tsx';

export function InvitesPage() {
  const { org, role } = useOrg();
  const queryClient = useQueryClient();
  const key = ['org', org.id, 'invites'] as const;
  const invites = useQuery({
    queryKey: key,
    queryFn: () => api('GET', `/api/orgs/${org.id}/invites`, { schema: invitesResponseSchema }),
    // Other people change this list: check again every time the tab opens (the cached
    // copy still shows at once).
    staleTime: 0,
  });
  const [errors, setErrors] = useState<Record<string, string>>({});

  const create = useMutation({
    mutationFn: (input: CreateInviteRequest) =>
      api('POST', `/api/orgs/${org.id}/invites`, { body: input, schema: inviteSchema }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: key }),
  });
  const revoke = useMutation({
    mutationFn: (inviteId: string) => api('DELETE', `/api/orgs/${org.id}/invites/${inviteId}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: key }),
  });

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = readForm(createInviteRequestSchema, formElement);
    setErrors(form.ok ? {} : form.errors);
    if (form.ok) {
      create.mutate(form.data, {
        onSuccess: () => {
          formElement.reset();
        },
      });
    }
  }

  const shown = { ...fieldErrors(create.error), ...errors };
  return (
    <div className="space-y-6">
      <Card>
        <h2 className="font-semibold">Invite someone</h2>
        <p className="mt-1 text-sm text-slate-600">
          They get an email with a link that works for 7 days. They join when they accept it, signed
          in with this address.
        </p>
        <form className="mt-4 grid gap-3 sm:grid-cols-[1fr_auto_auto]" onSubmit={submit} noValidate>
          <Field label="Email" name="email" type="email" error={shown.email} />
          <div>
            <label htmlFor="invite-role" className="block text-sm font-medium text-slate-700">
              Role
            </label>
            <select
              id="invite-role"
              name="role"
              defaultValue="staff"
              className="mt-1 block rounded-control border border-slate-300 px-3 py-2 text-sm"
            >
              <option value="staff">staff</option>
              {/* Managing admins is an owner's right; the API refuses it from admins. */}
              {role === 'owner' && <option value="admin">admin</option>}
            </select>
          </div>
          <Button type="submit" className="self-end" disabled={create.isPending}>
            Send invite
          </Button>
        </form>
        <div className="mt-4 space-y-3">
          <ErrorNotice error={create.error} />
          {create.isSuccess && <Notice tone="success">Invite sent to {create.data.email}.</Notice>}
          <DemoEmailNotice />
        </div>
      </Card>

      <div>
        <h2 className="mb-3 font-semibold">Pending invites</h2>
        <ErrorNotice error={invites.error ?? revoke.error} />
        {invites.isPending && <Loading />}
        {invites.data?.invites.length === 0 && (
          <p className="text-sm text-slate-600">No pending invites.</p>
        )}
        {invites.data && invites.data.invites.length > 0 && (
          <ul className="divide-y divide-slate-200 rounded-panel border border-slate-200 bg-white shadow-panel">
            {invites.data.invites.map((invite) => (
              <li key={invite.id} className="flex items-center justify-between gap-4 px-6 py-4">
                <div>
                  <p className="font-medium">
                    {invite.email} <span className="text-sm text-slate-600">as {invite.role}</span>
                  </p>
                  <p className="text-sm text-slate-600">
                    Invited by {invite.invitedBy?.name ?? 'a former member'} · expires{' '}
                    {formatDate(invite.expiresAt)}
                  </p>
                </div>
                {(role === 'owner' || invite.role === 'staff') && (
                  <Button
                    tone="secondary"
                    disabled={revoke.isPending}
                    onClick={() => {
                      revoke.mutate(invite.id);
                    }}
                  >
                    Revoke
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

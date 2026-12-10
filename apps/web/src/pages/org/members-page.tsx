// Members and their roles. The buttons shown follow the API's rules (design note,
// "Roles"), but only as a convenience: the API enforces every one of them.
import { membersResponseSchema, memberSchema, type Member, type Role } from '@stockroom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import { Button, ErrorNotice, Loading } from '../../components/ui.tsx';
import { api } from '../../lib/api.ts';
import { ME_QUERY_KEY } from '../../lib/auth.ts';
import { useOrg } from './org-layout.tsx';

export function MembersPage() {
  const { org, role: myRole, me } = useOrg();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const key = ['org', org.id, 'members'] as const;
  const members = useQuery({
    queryKey: key,
    queryFn: () => api('GET', `/api/orgs/${org.id}/members`, { schema: membersResponseSchema }),
    // Other people change this list: check again every time the tab opens (the cached
    // copy still shows at once).
    staleTime: 0,
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['org', org.id] });

  const changeRole = useMutation({
    mutationFn: ({ userId, role }: { userId: string; role: Role }) =>
      api('PATCH', `/api/orgs/${org.id}/members/${userId}`, {
        body: { role },
        schema: memberSchema,
      }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (userId: string) => api('DELETE', `/api/orgs/${org.id}/members/${userId}`),
    onSuccess: async (_data, userId) => {
      if (userId === me.user.id) {
        // Left the organisation: it's gone from this user's list.
        await queryClient.invalidateQueries({ queryKey: ME_QUERY_KEY });
        void navigate('/', { replace: true });
        return;
      }
      await refresh();
    },
  });

  if (members.isPending) return <Loading />;
  if (members.isError) return <ErrorNotice error={members.error} />;

  const canRemove = (target: Member) =>
    target.userId === me.user.id ||
    myRole === 'owner' ||
    (myRole === 'admin' && target.role === 'staff');

  return (
    <div className="space-y-4">
      <ErrorNotice error={changeRole.error ?? remove.error} />
      <table className="w-full overflow-hidden rounded-lg border border-slate-200 bg-white text-sm">
        <thead className="bg-slate-50 text-left text-slate-600">
          <tr>
            <th className="px-4 py-3 font-medium">Name</th>
            <th className="px-4 py-3 font-medium">Email</th>
            <th className="px-4 py-3 font-medium">Role</th>
            <th className="px-4 py-3" />
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-200">
          {members.data.members.map((member) => {
            const isMe = member.userId === me.user.id;
            return (
              <tr key={member.userId}>
                <td className="px-4 py-3">
                  {member.name}
                  {isMe && <span className="ml-2 text-xs text-slate-500">(you)</span>}
                </td>
                <td className="px-4 py-3 text-slate-600">{member.email}</td>
                <td className="px-4 py-3">
                  {myRole === 'owner' ? (
                    <select
                      aria-label={`Role of ${member.name}`}
                      className="rounded-md border border-slate-300 px-2 py-1"
                      value={member.role}
                      disabled={changeRole.isPending}
                      onChange={(event) => {
                        changeRole.mutate({
                          userId: member.userId,
                          role: event.target.value as Role,
                        });
                      }}
                    >
                      <option value="owner">owner</option>
                      <option value="admin">admin</option>
                      <option value="staff">staff</option>
                    </select>
                  ) : (
                    member.role
                  )}
                </td>
                <td className="px-4 py-3 text-right">
                  {canRemove(member) && (
                    <Button
                      tone="danger"
                      className="px-3 py-1"
                      disabled={remove.isPending}
                      onClick={() => {
                        const question = isMe
                          ? `Leave ${org.name}?`
                          : `Remove ${member.name} from ${org.name}?`;
                        if (window.confirm(question)) remove.mutate(member.userId);
                      }}
                    >
                      {isMe ? 'Leave' : 'Remove'}
                    </Button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {myRole === 'owner' && (
        <p className="text-xs text-slate-500">
          To hand over the organisation, make someone else owner, then change your own role.
        </p>
      )}
    </div>
  );
}

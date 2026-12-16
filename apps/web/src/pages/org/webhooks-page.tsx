// The shop's webhook endpoints (owners and admins): other systems that hear of its orders.
import {
  MAX_WEBHOOK_ENDPOINTS,
  webhooksResponseSchema,
  webhookWithSecretSchema,
  type CreateWebhookRequest,
} from '@stockroom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';
import { Card, ErrorNotice, Loading, Notice } from '../../components/ui.tsx';
import { EndpointForm, Pill, WebhookSecretNotice } from '../../components/webhook-ui.tsx';
import { api } from '../../lib/api.ts';
import { useOrg } from './org-layout.tsx';

export const webhooksQueryKey = (orgId: string) => ['org', orgId, 'webhooks'] as const;

export const WEBHOOK_GUIDE_URL =
  'https://github.com/nawasatwork/Stockroom/blob/main/docs/WEBHOOKS.md';

export function useWebhooks(orgId: string) {
  return useQuery({
    queryKey: webhooksQueryKey(orgId),
    queryFn: () => api('GET', `/api/orgs/${orgId}/webhooks`, { schema: webhooksResponseSchema }),
    // An endpoint can turn itself off: check whenever the tab opens.
    staleTime: 0,
  });
}

export function WebhooksPage() {
  const { org } = useOrg();
  const queryClient = useQueryClient();
  const webhooks = useWebhooks(org.id);
  const create = useMutation({
    mutationFn: (input: CreateWebhookRequest) =>
      api('POST', `/api/orgs/${org.id}/webhooks`, { body: input, schema: webhookWithSecretSchema }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: webhooksQueryKey(org.id) }),
  });

  if (webhooks.isPending) return <Loading />;
  if (webhooks.isError) return <ErrorNotice error={webhooks.error} />;
  const { available, endpoints } = webhooks.data;

  return (
    <div className="space-y-6">
      <p className="max-w-2xl text-sm text-slate-600">
        A webhook tells another system about your orders as they happen: we send a signed message to
        its address.{' '}
        <a
          className="text-indigo-700 hover:underline"
          href={WEBHOOK_GUIDE_URL}
          target="_blank"
          rel="noreferrer"
        >
          How to receive them
        </a>
      </p>

      {!available && <Notice tone="warning">Webhooks are not set up on this server.</Notice>}
      {create.data !== undefined && <WebhookSecretNotice secret={create.data.secret} />}

      {endpoints.length > 0 && (
        <ul className="divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white">
          {endpoints.map((endpoint) => (
            <li key={endpoint.id} className="flex items-center justify-between gap-4 px-6 py-4">
              <div className="min-w-0">
                <Link
                  className="font-medium break-all text-indigo-700 hover:underline"
                  to={endpoint.id}
                >
                  {endpoint.url}
                </Link>
                <p className="text-sm text-slate-500">{endpoint.events.join(', ')}</p>
              </div>
              {endpoint.enabled ? (
                <Pill tone="good">On</Pill>
              ) : (
                <Pill tone={endpoint.disabledReason === 'member' ? 'off' : 'bad'}>Off</Pill>
              )}
            </li>
          ))}
        </ul>
      )}

      {available &&
        (endpoints.length >= MAX_WEBHOOK_ENDPOINTS ? (
          <p className="text-sm text-slate-500">
            A shop can have {MAX_WEBHOOK_ENDPOINTS} endpoints. Delete one to add another.
          </p>
        ) : (
          <Card className="max-w-2xl">
            <h2 className="mb-4 font-semibold">Add an endpoint</h2>
            <EndpointForm
              // Empty again once the last one was added.
              key={endpoints.length}
              submitLabel="Add endpoint"
              pending={create.isPending}
              error={create.error}
              onSubmit={(input) => {
                create.mutate(input);
              }}
            />
          </Card>
        ))}
    </div>
  );
}

// One webhook endpoint: its settings, its secret, and the log of everything sent there,
// with the failed deliveries ("dead letters") to look into and send again.
import {
  WEBHOOK_SECRET_OVERLAP_HOURS,
  webhookDeliveriesResponseSchema,
  webhookDeliverySchema,
  webhookDeliveryStatusSchema,
  webhookEndpointSchema,
  webhookWithSecretSchema,
  type UpdateWebhookRequest,
  type WebhookDelivery,
  type WebhookEndpoint,
} from '@stockroom/shared';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { SelectField } from '../../components/catalogue-ui.tsx';
import { Button, Card, ErrorNotice, Loading, Notice } from '../../components/ui.tsx';
import { EndpointForm, Pill, WebhookSecretNotice } from '../../components/webhook-ui.tsx';
import { api } from '../../lib/api.ts';
import { withFilter } from '../../lib/catalogue.ts';
import { attemptText, DELIVERY_LABELS, offText, prettyJson } from '../../lib/webhooks.ts';
import { formatDate } from '../sessions-page.tsx';
import { useOrg } from './org-layout.tsx';
import { useWebhooks, webhooksQueryKey } from './webhooks-page.tsx';

export function WebhookPage() {
  const { org } = useOrg();
  const { webhookId = '' } = useParams();
  const webhooks = useWebhooks(org.id);

  if (webhooks.isPending) return <Loading />;
  if (webhooks.isError) return <ErrorNotice error={webhooks.error} />;
  const endpoint = webhooks.data.endpoints.find(({ id }) => id === webhookId);
  if (endpoint === undefined) {
    return (
      <Notice tone="warning">
        This endpoint doesn&apos;t exist (any more).{' '}
        <Link className="font-medium underline" to=".." relative="path">
          Back to webhooks
        </Link>
      </Notice>
    );
  }
  return (
    <div className="space-y-8">
      <div>
        <Link className="text-sm text-slate-600 hover:underline" to=".." relative="path">
          ← Webhooks
        </Link>
        <h2 className="mt-1 text-xl font-semibold break-all">{endpoint.url}</h2>
      </div>
      <Endpoint key={endpoint.id} endpoint={endpoint} />
      <Deliveries endpoint={endpoint} />
    </div>
  );
}

function Endpoint({ endpoint }: { endpoint: WebhookEndpoint }) {
  const { org } = useOrg();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const path = `/api/orgs/${org.id}/webhooks/${endpoint.id}`;
  const refresh = () => queryClient.invalidateQueries({ queryKey: webhooksQueryKey(org.id) });

  const update = useMutation({
    mutationFn: (changes: UpdateWebhookRequest) =>
      api('PATCH', path, { body: changes, schema: webhookEndpointSchema }),
    onSuccess: refresh,
  });
  const replace = useMutation({
    mutationFn: () => api('POST', `${path}/secret`, { body: {}, schema: webhookWithSecretSchema }),
    onSuccess: refresh,
  });
  const test = useMutation({
    mutationFn: () => api('POST', `${path}/test`, { body: {}, schema: webhookDeliverySchema }),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: () => api('DELETE', path),
    onSuccess: async () => {
      await navigate('..', { relative: 'path' });
      await refresh();
    },
  });
  const off = offText(endpoint);

  return (
    <div className="space-y-4">
      {off !== null && (
        <Notice tone={endpoint.disabledReason === 'member' ? 'info' : 'warning'}>{off}</Notice>
      )}
      <div className="flex flex-wrap gap-3">
        <Button
          tone="secondary"
          disabled={!endpoint.enabled || test.isPending}
          onClick={() => {
            test.mutate();
          }}
        >
          Send test event
        </Button>
        <Button
          tone="secondary"
          disabled={update.isPending}
          onClick={() => {
            update.mutate({ enabled: !endpoint.enabled });
          }}
        >
          {endpoint.enabled ? 'Turn off' : 'Turn on'}
        </Button>
        <Button
          tone="secondary"
          disabled={replace.isPending}
          onClick={() => {
            const hours = String(WEBHOOK_SECRET_OVERLAP_HOURS);
            if (window.confirm(`Make a new secret? The old one still works for ${hours} hours.`)) {
              replace.mutate();
            }
          }}
        >
          Replace secret
        </Button>
        <Button
          tone="danger"
          disabled={remove.isPending}
          onClick={() => {
            if (window.confirm('Delete this endpoint and its delivery log?')) remove.mutate();
          }}
        >
          Delete
        </Button>
      </div>
      <ErrorNotice error={replace.error ?? test.error ?? remove.error} />
      {replace.data !== undefined && <WebhookSecretNotice secret={replace.data.secret} />}
      {endpoint.previousSecretUntil !== null && (
        <p className="text-sm text-slate-600">
          Messages are signed with the old secret too until{' '}
          {formatDate(endpoint.previousSecretUntil)}.
        </p>
      )}
      <Card className="max-w-2xl">
        <EndpointForm
          endpoint={endpoint}
          submitLabel="Save changes"
          pending={update.isPending}
          error={update.error}
          onSubmit={(changes) => {
            update.mutate(changes);
          }}
        />
      </Card>
    </div>
  );
}

function Deliveries({ endpoint }: { endpoint: WebhookEndpoint }) {
  const { org } = useOrg();
  const [search, setSearch] = useSearchParams();
  const status = webhookDeliveryStatusSchema.safeParse(search.get('status')).data;
  const path = `/api/orgs/${org.id}/webhooks/${endpoint.id}/deliveries`;
  const log = useInfiniteQuery({
    // Under the endpoints' key, so whatever refreshes them refreshes the log.
    queryKey: [...webhooksQueryKey(org.id), endpoint.id, 'deliveries', status ?? ''],
    staleTime: 0,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams();
      if (status !== undefined) params.set('status', status);
      if (pageParam !== undefined) params.set('before', pageParam);
      return api('GET', `${path}?${params.toString()}`, {
        schema: webhookDeliveriesResponseSchema,
      });
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    // Most deliveries are over in a second or two: follow those that aren't.
    refetchInterval: (query) =>
      query.state.data?.pages.some((page) => page.deliveries.some(isFresh)) ? 2_000 : 30_000,
  });
  const deliveries = log.data?.pages.flatMap((page) => page.deliveries) ?? [];

  return (
    <section className="space-y-3" aria-labelledby="deliveries-heading">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h3 id="deliveries-heading" className="font-semibold">
            Deliveries
          </h3>
          <p className="text-sm text-slate-600">Kept for 30 days.</p>
        </div>
        <SelectField
          label="Show"
          name="status"
          value={status ?? ''}
          onChange={(event) => {
            setSearch((current) => withFilter(current, 'status', event.target.value), {
              replace: true,
            });
          }}
        >
          <option value="">All</option>
          <option value="dead">Failed</option>
          <option value="pending">Trying</option>
          <option value="delivered">Delivered</option>
        </SelectField>
      </div>
      <ErrorNotice error={log.error} />
      {log.isPending && <Loading />}
      {log.isSuccess && deliveries.length === 0 && (
        <p className="rounded-panel border border-dashed border-slate-300 bg-white px-6 py-10 text-center text-sm text-slate-600">
          {status === undefined
            ? 'Nothing sent yet. Try "Send test event".'
            : 'No deliveries like this.'}
        </p>
      )}
      {deliveries.length > 0 && (
        <ul className="divide-y divide-slate-200 rounded-panel border border-slate-200 bg-white shadow-panel">
          {deliveries.map((delivery) => (
            <DeliveryRow
              key={delivery.id}
              delivery={delivery}
              path={path}
              canSend={endpoint.enabled}
            />
          ))}
        </ul>
      )}
      {log.hasNextPage && (
        <Button
          tone="secondary"
          disabled={log.isFetchingNextPage}
          onClick={() => {
            void log.fetchNextPage();
          }}
        >
          {log.isFetchingNextPage ? 'Loading…' : 'Show older deliveries'}
        </Button>
      )}
    </section>
  );
}

/** Still in its first quick attempts. Later ones are minutes or hours apart. */
const isFresh = ({ status, attempts }: WebhookDelivery) =>
  status === 'pending' && attempts.length < 2;

const DELIVERY_TONES = { delivered: 'good', pending: 'busy', dead: 'bad' } as const;

function DeliveryRow({
  delivery,
  path,
  canSend,
}: {
  delivery: WebhookDelivery;
  path: string;
  canSend: boolean;
}) {
  const { org } = useOrg();
  const queryClient = useQueryClient();
  const again = useMutation({
    mutationFn: () =>
      api('POST', `${path}/${delivery.id}/again`, { body: {}, schema: webhookDeliverySchema }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: webhooksQueryKey(org.id) }),
  });
  const last = delivery.attempts.at(-1);
  return (
    <li className="px-6 py-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="flex items-center gap-3">
            <code className="font-medium">{delivery.type}</code>
            <Pill tone={DELIVERY_TONES[delivery.status]}>{DELIVERY_LABELS[delivery.status]}</Pill>
          </p>
          <p className="mt-1 text-slate-600">
            {formatDate(delivery.createdAt)}
            {last !== undefined && ` · ${attemptText(last)}`}
            {delivery.attempts.length > 1 && ` · ${String(delivery.attempts.length)} attempts`}
            {delivery.attempts.length > 0 &&
              delivery.nextAttemptAt !== null &&
              ` · next try ${formatDate(delivery.nextAttemptAt)}`}
          </p>
        </div>
        {delivery.status !== 'pending' && (
          <Button
            tone="secondary"
            disabled={!canSend || again.isPending}
            onClick={() => {
              again.mutate();
            }}
          >
            Send again
          </Button>
        )}
      </div>
      <ErrorNotice error={again.error} />
      <details className="mt-2">
        <summary className="cursor-pointer text-slate-600">Details</summary>
        <div className="mt-3 space-y-3">
          <p className="text-slate-600">
            Message id: <code>{delivery.messageId}</code>
          </p>
          <ol className="space-y-2">
            {delivery.attempts.map((attempt) => (
              <li key={attempt.at}>
                {formatDate(attempt.at)}: {attemptText(attempt)}
                {attempt.response !== '' && <Code label="Answer">{attempt.response}</Code>}
              </li>
            ))}
          </ol>
          <Code label="Message">{prettyJson(delivery.body)}</Code>
        </div>
      </details>
    </li>
  );
}

function Code({ label, children }: { label: string; children: string }) {
  return (
    <div className="mt-2">
      <p className="text-xs font-medium text-slate-600">{label}</p>
      <pre
        aria-label={label}
        className="mt-1 max-h-64 overflow-auto rounded bg-slate-50 p-3 text-xs whitespace-pre-wrap"
      >
        {children}
      </pre>
    </div>
  );
}

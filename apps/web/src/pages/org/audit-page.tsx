// The organisation's audit log, newest first, a page at a time (cursor paging).
import {
  auditLogResponseSchema,
  importCountsSchema,
  orderStatusSchema,
  type AuditEvent,
} from '@stockroom/shared';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Button, ErrorNotice, Loading } from '../../components/ui.tsx';
import { api } from '../../lib/api.ts';
import { changesText } from '../../lib/imports.ts';
import { ORDER_STATUS_LABELS } from '../../lib/orders.ts';
import { formatDate } from '../sessions-page.tsx';
import { useOrg } from './org-layout.tsx';

const PAGE_SIZE = 25;

export function AuditPage() {
  const { org } = useOrg();
  const log = useInfiniteQuery({
    queryKey: ['org', org.id, 'audit'],
    // Other people change this list: check again every time the tab opens (the cached
    // copy still shows at once).
    staleTime: 0,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
      if (pageParam !== undefined) params.set('before', pageParam);
      return api('GET', `/api/orgs/${org.id}/audit?${params.toString()}`, {
        schema: auditLogResponseSchema,
      });
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });

  if (log.isPending) return <Loading />;
  if (log.isError) return <ErrorNotice error={log.error} />;
  const events = log.data.pages.flatMap((page) => page.events);

  return (
    <div className="space-y-4">
      <ul className="divide-y divide-slate-200 rounded-panel border border-slate-200 bg-white shadow-panel">
        {events.map((event) => (
          <li key={event.id} className="flex items-start justify-between gap-4 px-6 py-3 text-sm">
            <div>
              <p>
                {/* No person and no address: our own scheduled or background work. */}
                <strong>
                  {event.actor?.name ?? (event.ip === '' ? 'Stockroom' : 'Someone')}
                </strong>{' '}
                {describe(event)}
              </p>
              <p className="text-xs text-slate-600">
                {event.actor?.email}
                {event.ip !== '' && ` · ${event.ip}`}
              </p>
            </div>
            <time className="shrink-0 text-xs text-slate-600" dateTime={event.at}>
              {formatDate(event.at)}
            </time>
          </li>
        ))}
      </ul>
      {log.hasNextPage && (
        <Button
          tone="secondary"
          disabled={log.isFetchingNextPage}
          onClick={() => {
            void log.fetchNextPage();
          }}
        >
          {log.isFetchingNextPage ? 'Loading…' : 'Show older events'}
        </Button>
      )}
    </div>
  );
}

/** One readable line per action; unknown actions fall back to their name. */
export function describe(event: AuditEvent): string {
  const meta = event.meta as Record<string, string | undefined>;
  switch (event.action) {
    case 'org.created':
      return 'created the organisation';
    case 'org.updated':
      return `changed the shop settings (${changedFields(event.meta, SETTING_NAMES)})`;
    case 'product.created':
      return `added the product ${meta.name ?? ''} (${meta.sku ?? '?'})`;
    case 'product.updated':
      return `changed a product (${changedFields(event.meta, PRODUCT_FIELD_NAMES)})`;
    case 'product.image_added':
      return `added an image to ${meta.name ?? 'a product'}`;
    case 'product.image_removed':
      return `removed an image from ${meta.name ?? 'a product'}`;
    case 'variant.created':
      return `added the variant ${meta.sku ?? '?'}`;
    case 'variant.updated':
      return `changed the variant ${meta.sku ?? '?'} (${changedFields(event.meta, VARIANT_FIELD_NAMES)})`;
    case 'variant.archived':
      return `archived the variant ${meta.sku ?? '?'}`;
    case 'order.placed':
      return `placed order #${meta.number ?? '?'}`;
    case 'order.status_changed':
      return `changed order #${meta.number ?? '?'} from ${statusName(meta.from)} to ${statusName(meta.to)}${meta.reason === undefined ? '' : ` (${meta.reason})`}`;
    case 'payment.refund_requested':
      return `asked for a refund of order #${meta.number ?? '?'}`;
    case 'payment.refund_failed':
      return `noted that the refund of order #${meta.number ?? '?'} failed`;
    case 'payment.late_refunded':
      return `refunded a payment that arrived after order #${meta.number ?? '?'} was cancelled`;
    case 'import.applied':
      return `imported ${meta.fileName ?? 'a file'}${importSummary(event.meta)}`;
    case 'webhook.created':
      return `added a webhook to ${meta.host ?? '?'}`;
    case 'webhook.updated':
      return `changed the webhook to ${meta.host ?? '?'}${webhookSwitch(event.meta.enabled)}`;
    case 'webhook.deleted':
      return `deleted the webhook to ${meta.host ?? '?'}`;
    case 'webhook.secret_replaced':
      return `replaced the secret of the webhook to ${meta.host ?? '?'}`;
    case 'webhook.disabled':
      return `turned off the webhook to ${meta.host ?? '?'} (${meta.reason === 'gone' ? 'the receiver wants no more events' : 'too many failed deliveries'})`;
    case 'api_key.created':
      return `made the API key "${meta.name ?? '?'}" (${meta.prefix ?? '?'}…)`;
    case 'api_key.revoked':
      return `revoked the API key "${meta.name ?? '?'}" (${meta.prefix ?? '?'}…)`;
    case 'member.invited':
      return `invited ${meta.email ?? 'someone'} as ${meta.role ?? 'member'}`;
    case 'invite.revoked':
      return `revoked the invite for ${meta.email ?? 'someone'}`;
    case 'member.joined':
      return `joined as ${meta.role ?? 'member'}`;
    case 'member.role_changed':
      return `changed a member's role from ${meta.from ?? '?'} to ${meta.to ?? '?'}`;
    case 'member.removed':
      return `removed a member (${meta.role ?? 'member'})`;
    case 'member.left':
      return 'left the organisation';
    default:
      return event.action;
  }
}

/** " (2 new products and 1 update)", from the counts in the event. */
function importSummary(meta: unknown): string {
  const counts = importCountsSchema.safeParse(meta);
  const text = counts.success ? changesText({ counts: counts.data }) : null;
  return text === null ? '' : ` (${text})`;
}

function webhookSwitch(enabled: unknown): string {
  if (typeof enabled !== 'boolean') return '';
  return enabled ? ' (turned on)' : ' (turned off)';
}

/** "awaiting payment" for "pending"; the raw value if it isn't a status. */
function statusName(status: string | undefined): string {
  const parsed = orderStatusSchema.safeParse(status);
  return parsed.success ? ORDER_STATUS_LABELS[parsed.data].toLowerCase() : (status ?? '?');
}

const SETTING_NAMES: Record<string, string> = {
  name: 'name',
  currency: 'currency',
  shopOpen: 'shop open',
};

const PRODUCT_FIELD_NAMES: Record<string, string> = {
  name: 'name',
  description: 'description',
  status: 'status',
};

const VARIANT_FIELD_NAMES: Record<string, string> = {
  sku: 'SKU',
  title: 'name',
  priceMinor: 'price',
};

/** "name, currency" from `{ changes: { name: {...}, currency: {...} } }`. */
function changedFields(meta: Record<string, unknown>, names: Record<string, string>): string {
  const changes = meta.changes;
  if (typeof changes !== 'object' || changes === null) return 'details';
  return Object.keys(changes)
    .map((field) => names[field] ?? field)
    .join(', ');
}

// The shop's orders, newest first, in groups by day. Status filter and search (order number
// or the start of a customer's email) live in the URL; pages load with the API's cursor
// ("Load more").
import { formatMoney, ordersResponseSchema, type OrderStatus } from '@stockroom/shared';
import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router';
import { OrderStatusBadge } from '../../components/catalogue-ui.tsx';
import { LiveMark } from '../../components/live-mark.tsx';
import {
  Button,
  DataTable,
  EmptyState,
  ErrorNotice,
  FilterChips,
  INPUT,
  LINK,
  LinkButton,
  Loading,
  TABLE_HEAD,
} from '../../components/ui.tsx';
import { api } from '../../lib/api.ts';
import { withFilter } from '../../lib/catalogue.ts';
import {
  formatTime,
  groupByDay,
  ORDER_STATUS_LABELS,
  orderFiltersFromSearch,
  ordersApiQuery,
} from '../../lib/orders.ts';
import { ordersQueryKey } from '../../lib/query-keys.ts';
import { useSearchBox } from '../../lib/use-search-box.ts';
import { useOrg } from './org-layout.tsx';

const STATUS_OPTIONS: { value: OrderStatus | ''; label: string }[] = [
  { value: '', label: 'All' },
  ...Object.entries(ORDER_STATUS_LABELS).map(([value, label]) => ({
    value: value as OrderStatus,
    label,
  })),
];

const COLUMNS = 6;

export function OrdersPage() {
  const { org, live, me } = useOrg();
  const [search, setSearch] = useSearchParams();
  const filters = orderFiltersFromSearch(search);
  const [typed, setTyped] = useSearchBox(filters.q, setSearch);

  const orders = useInfiniteQuery({
    queryKey: [...ordersQueryKey(org.id), filters],
    // Orders change all day (colleagues, expiring holds): check whenever the tab opens.
    staleTime: 0,
    placeholderData: keepPreviousData,
    initialPageParam: undefined as number | undefined,
    queryFn: ({ pageParam }) =>
      api('GET', `/api/orgs/${org.id}/orders?${ordersApiQuery(filters, pageParam)}`, {
        schema: ordersResponseSchema,
      }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });

  const list = orders.data?.pages.flatMap((page) => page.orders) ?? [];
  const days = groupByDay(list);
  const filtered = filters.q !== '' || filters.status !== '';

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <LiveMark status={live} />
        <LinkButton to="new">New order</LinkButton>
      </div>

      <div className="flex flex-wrap items-end gap-x-4 gap-y-3">
        <div className="min-w-56 flex-1">
          <label htmlFor="order-search" className="block text-sm font-medium text-slate-700">
            Search
          </label>
          <input
            id="order-search"
            type="search"
            value={typed}
            onChange={(event) => {
              setTyped(event.target.value);
            }}
            // The demo finds orders by number only (ADR 0030): customers' emails are hidden.
            placeholder={me.demo ? 'Order number' : 'Order number or customer email'}
            className={`mt-1 ${INPUT}`}
          />
        </div>
        <FilterChips
          label="Status"
          value={filters.status}
          options={STATUS_OPTIONS}
          onChange={(status) => {
            setSearch((current) => withFilter(current, 'status', status), { replace: true });
          }}
        />
      </div>

      {orders.isPending ? (
        <Loading />
      ) : orders.isError ? (
        <ErrorNotice error={orders.error} />
      ) : list.length === 0 ? (
        <EmptyState>
          {filtered
            ? 'No orders match these filters.'
            : 'No orders yet. Enter a phone or email order with "New order".'}
        </EmptyState>
      ) : (
        <DataTable label="Orders">
          <thead className={TABLE_HEAD}>
            <tr>
              <th className="px-4 py-3">Order</th>
              <th className="px-4 py-3">Customer</th>
              <th className="px-4 py-3">Status</th>
              <th className="px-4 py-3 text-right">Items</th>
              <th className="px-4 py-3 text-right">Total</th>
              <th className="px-4 py-3">Time</th>
            </tr>
          </thead>
          {/* One body per day: a screen reader announces the day as the rows' group. */}
          {days.map((day) => (
            <tbody
              key={day.key}
              aria-labelledby={`day-${day.key}`}
              className="divide-y divide-slate-100"
            >
              <tr className="bg-slate-50">
                <th
                  id={`day-${day.key}`}
                  scope="rowgroup"
                  colSpan={COLUMNS}
                  className="px-4 py-2 text-left text-xs font-semibold tracking-wide text-slate-600 uppercase"
                >
                  {day.label}
                </th>
              </tr>
              {day.orders.map((order) => (
                <tr key={order.id} className="hover:bg-slate-50/60">
                  <td className="px-4 py-3">
                    <Link className={LINK} to={order.id}>
                      #{order.number}
                    </Link>
                    {order.source !== 'staff' && (
                      <p className="text-xs text-slate-600">
                        {order.source === 'api' ? 'API' : 'Online'}
                      </p>
                    )}
                  </td>
                  <td className="max-w-64 px-4 py-3">
                    <p className="truncate" title={order.customer.name}>
                      {order.customer.name}
                    </p>
                    {order.customer.email !== null && (
                      <p className="truncate text-xs text-slate-600" title={order.customer.email}>
                        {order.customer.email}
                      </p>
                    )}
                  </td>
                  <td className="px-4 py-3">
                    <OrderStatusBadge status={order.status} />
                  </td>
                  <td className="px-4 py-3 text-right tabular-nums">{order.itemCount}</td>
                  <td className="px-4 py-3 text-right font-medium tabular-nums">
                    {formatMoney(order.totalMinor, order.currency)}
                  </td>
                  <td className="px-4 py-3 text-slate-600 tabular-nums">
                    <time dateTime={order.createdAt} title={new Date(order.createdAt).toString()}>
                      {formatTime(order.createdAt)}
                    </time>
                  </td>
                </tr>
              ))}
            </tbody>
          ))}
        </DataTable>
      )}

      {orders.hasNextPage && (
        <Button
          tone="secondary"
          disabled={orders.isFetchingNextPage}
          onClick={() => {
            void orders.fetchNextPage();
          }}
        >
          {orders.isFetchingNextPage ? 'Loading…' : 'Load more'}
        </Button>
      )}
    </div>
  );
}

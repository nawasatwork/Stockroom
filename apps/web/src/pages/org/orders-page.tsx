// The shop's orders, newest first. Status filter and search (order number or the start of
// a customer's email) live in the URL; pages load with the API's cursor ("Load more").
import { formatMoney, ordersResponseSchema } from '@stockroom/shared';
import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router';
import { OrderStatusBadge, SelectField } from '../../components/catalogue-ui.tsx';
import { LiveMark } from '../../components/live-mark.tsx';
import { Button, ErrorNotice, LinkButton, Loading } from '../../components/ui.tsx';
import { api } from '../../lib/api.ts';
import { withFilter } from '../../lib/catalogue.ts';
import { ORDER_STATUS_LABELS, orderFiltersFromSearch, ordersApiQuery } from '../../lib/orders.ts';
import { ordersQueryKey } from '../../lib/query-keys.ts';
import { useSearchBox } from '../../lib/use-search-box.ts';
import { formatDate } from '../sessions-page.tsx';
import { useOrg } from './org-layout.tsx';

export function OrdersPage() {
  const { org, live } = useOrg();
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
  const filtered = filters.q !== '' || filters.status !== '';

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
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
            placeholder="Order number or customer email"
            className="mt-1 block w-full rounded-md border border-slate-300 px-3 py-2 text-sm"
          />
        </div>
        <SelectField
          label="Status"
          name="status"
          value={filters.status}
          onChange={(e) => {
            setSearch((current) => withFilter(current, 'status', e.target.value), {
              replace: true,
            });
          }}
        >
          <option value="">Any</option>
          {Object.entries(ORDER_STATUS_LABELS).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </SelectField>
        <LinkButton to="new">New order</LinkButton>
      </div>

      <LiveMark status={live} />

      {orders.isPending ? (
        <Loading />
      ) : orders.isError ? (
        <ErrorNotice error={orders.error} />
      ) : list.length === 0 ? (
        <p className="rounded-lg border border-dashed border-slate-300 bg-white px-6 py-10 text-center text-sm text-slate-600">
          {filtered
            ? 'No orders match these filters.'
            : 'No orders yet. Enter a phone or email order with "New order".'}
        </p>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-left text-slate-600">
              <tr>
                <th className="px-4 py-3 font-medium">Order</th>
                <th className="px-4 py-3 font-medium">Customer</th>
                <th className="px-4 py-3 font-medium">Status</th>
                <th className="px-4 py-3 text-right font-medium">Items</th>
                <th className="px-4 py-3 text-right font-medium">Total</th>
                <th className="px-4 py-3 font-medium">Placed</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {list.map((order) => (
                <tr key={order.id}>
                  <td className="px-4 py-3">
                    <Link className="font-medium text-indigo-700 hover:underline" to={order.id}>
                      #{order.number}
                    </Link>
                    {order.source !== 'staff' && (
                      <p className="text-xs text-slate-500">
                        {order.source === 'api' ? 'API' : 'Online'}
                      </p>
                    )}
                  </td>
                  <td className="px-4 py-3">
                    <p>{order.customer.name}</p>
                    {order.customer.email !== null && (
                      <p className="text-xs text-slate-500">{order.customer.email}</p>
                    )}
                  </td>
                  <td className="px-4 py-3">
                    <OrderStatusBadge status={order.status} />
                  </td>
                  <td className="px-4 py-3 text-right tabular-nums">{order.itemCount}</td>
                  <td className="px-4 py-3 text-right tabular-nums">
                    {formatMoney(order.totalMinor, order.currency)}
                  </td>
                  <td className="px-4 py-3 text-slate-600">
                    <time dateTime={order.createdAt}>{formatDate(order.createdAt)}</time>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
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

// One order: customer, lines, total, history, and the status changes this member may make.
// The buttons come from the same transition table the API enforces (ADR 0017); if a
// colleague changed the order meanwhile, the API refuses and the page shows the new status.
import {
  allowedTransitions,
  ErrorCode,
  formatMoney,
  orderSchema,
  type Order,
  type OrderStatus,
} from '@stockroom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { OrderStatusBadge } from '../../components/catalogue-ui.tsx';
import { Button, Card, ErrorNotice, Field, Loading, Notice } from '../../components/ui.tsx';
import { api, ApiError } from '../../lib/api.ts';
import { errorMessage } from '../../lib/api-error.ts';
import { holdText, isFinal, ORDER_STATUS_LABELS, TRANSITION_ACTIONS } from '../../lib/orders.ts';
import { formatDate } from '../sessions-page.tsx';
import { ordersQueryKey } from './orders-page.tsx';
import { useOrg } from './org-layout.tsx';
import { productsQueryKey } from './products-page.tsx';

export const orderQueryKey = (orgId: string, orderId: string) =>
  [...ordersQueryKey(orgId), orderId] as const;

export function OrderPage() {
  const { org } = useOrg();
  const { orderId = '' } = useParams();

  const order = useQuery({
    queryKey: orderQueryKey(org.id, orderId),
    queryFn: () =>
      api('GET', `/api/orgs/${org.id}/orders/${encodeURIComponent(orderId)}`, {
        schema: orderSchema,
      }),
    staleTime: 0,
    retry: false,
  });

  if (order.isPending) return <Loading />;
  if (order.isError) {
    return order.error instanceof ApiError && order.error.status === 404 ? (
      <Notice tone="warning">
        This order doesn't exist in this shop.{' '}
        <Link className="font-medium underline" to=".." relative="path">
          Back to orders
        </Link>
      </Notice>
    ) : (
      <ErrorNotice error={order.error} />
    );
  }

  const o = order.data;
  const hold = o.status === 'pending' ? holdText(o.holdUntil) : null;
  return (
    <div className="space-y-6">
      <div>
        <Link className="text-sm text-slate-600 hover:underline" to=".." relative="path">
          ← Orders
        </Link>
        <div className="mt-1 flex items-center gap-3">
          <h2 className="text-xl font-semibold">Order #{o.number}</h2>
          <OrderStatusBadge status={o.status} />
        </div>
        <p className="mt-1 text-sm text-slate-600">
          {o.source === 'checkout' ? 'Placed online' : 'Entered by staff'} on{' '}
          {formatDate(o.createdAt)}
        </p>
      </div>

      {hold !== null && <Notice>{hold}</Notice>}

      <StatusActions order={o} />

      <div className="grid gap-6 lg:grid-cols-3">
        <section className="space-y-3 lg:col-span-2">
          <h3 className="font-semibold">Items</h3>
          <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-left text-slate-600">
                <tr>
                  <th className="px-4 py-3 font-medium">Item</th>
                  <th className="px-4 py-3 text-right font-medium">Price</th>
                  <th className="px-4 py-3 text-right font-medium">Quantity</th>
                  <th className="px-4 py-3 text-right font-medium">Total</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200">
                {o.lines.map((line) => (
                  <tr key={line.variantId}>
                    <td className="px-4 py-3">
                      <Link
                        className="text-indigo-700 hover:underline"
                        to={`../../products/${line.productId}`}
                        relative="path"
                      >
                        {line.name}
                        {line.title !== '' && ` (${line.title})`}
                      </Link>
                      <p className="font-mono text-xs text-slate-500">{line.sku}</p>
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums">
                      {formatMoney(line.unitPriceMinor, o.currency)}
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums">{line.quantity}</td>
                    <td className="px-4 py-3 text-right tabular-nums">
                      {formatMoney(line.lineTotalMinor, o.currency)}
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t border-slate-200 font-semibold">
                  <td className="px-4 py-3" colSpan={3}>
                    Total
                  </td>
                  <td className="px-4 py-3 text-right tabular-nums">
                    {formatMoney(o.totalMinor, o.currency)}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
          <p className="text-xs text-slate-500">Prices as they were when the order was placed.</p>
        </section>

        <div className="space-y-6">
          <section className="space-y-2">
            <h3 className="font-semibold">Customer</h3>
            <Card className="text-sm">
              <p className="font-medium">{o.customer.name}</p>
              <p className="text-slate-600">{o.customer.email ?? 'No email given'}</p>
            </Card>
          </section>
          <History order={o} />
        </div>
      </div>
    </div>
  );
}

function StatusActions({ order }: { order: Order }) {
  const { org, role } = useOrg();
  const queryClient = useQueryClient();
  const [reason, setReason] = useState('');
  const next = allowedTransitions(order.status, role);

  const change = useMutation({
    mutationFn: (to: OrderStatus) =>
      api('POST', `/api/orgs/${org.id}/orders/${order.id}/transitions`, {
        body: { to, reason },
        schema: orderSchema,
      }),
    onSuccess: async (updated) => {
      setReason('');
      queryClient.setQueryData(orderQueryKey(org.id, order.id), updated);
      // The list shows statuses, and stock moved: both are out of date now.
      await queryClient.invalidateQueries({ queryKey: ordersQueryKey(org.id), exact: false });
      await queryClient.invalidateQueries({ queryKey: productsQueryKey(org.id) });
    },
    onError: async (error) => {
      // Someone else changed it, or its hold ran out: show the order as it is now.
      if (error instanceof ApiError && error.code === ErrorCode.INVALID_TRANSITION) {
        await queryClient.invalidateQueries({ queryKey: ordersQueryKey(org.id) });
        await queryClient.invalidateQueries({ queryKey: productsQueryKey(org.id) });
      }
    },
  });

  const done = change.isSuccess && (
    <Notice tone="success">
      Order marked {ORDER_STATUS_LABELS[change.data.status].toLowerCase()}.
    </Notice>
  );

  if (next.length === 0) {
    // Nothing more this member can do; the confirmation of the last change stays visible.
    return (
      <div className="max-w-2xl space-y-2">
        {done}
        {/* Staff on a fulfilled order: a refund is still possible, just not theirs to make. */}
        {allowedTransitions(order.status, 'owner').length > 0 && (
          <p className="text-sm text-slate-600">
            Only an owner or admin can change this order now.
          </p>
        )}
      </div>
    );
  }

  const conflict =
    change.error instanceof ApiError && change.error.code === ErrorCode.INVALID_TRANSITION;
  return (
    <Card className="max-w-2xl">
      <section aria-label="Change status" className="space-y-4">
        {done}
        {conflict ? (
          <Notice tone="warning">{errorMessage(change.error)}</Notice>
        ) : (
          <ErrorNotice error={change.error} />
        )}
        <Field
          label="Note (optional)"
          name="reason"
          value={reason}
          maxLength={200}
          onChange={(event) => {
            setReason(event.target.value);
          }}
          hint='Kept in the order history, like "Paid by bank transfer".'
        />
        <div className="flex flex-wrap gap-2">
          {next.map((to) => (
            <Button
              key={to}
              tone={isFinal(to) ? 'danger' : 'primary'}
              disabled={change.isPending}
              onClick={() => {
                if (
                  isFinal(to) &&
                  !window.confirm(
                    `${TRANSITION_ACTIONS[to]} #${String(order.number)}? This can't be undone.`,
                  )
                ) {
                  return;
                }
                change.mutate(to);
              }}
            >
              {TRANSITION_ACTIONS[to]}
            </Button>
          ))}
        </div>
      </section>
    </Card>
  );
}

function History({ order }: { order: Order }) {
  return (
    <section className="space-y-2">
      <h3 className="font-semibold">History</h3>
      <ol className="space-y-3 text-sm">
        {[...order.history].reverse().map((entry) => (
          <li key={`${entry.at}-${entry.to}`} className="border-l-2 border-slate-200 pl-3">
            <p>
              <span className="font-medium">
                {entry.from === null ? 'Placed' : ORDER_STATUS_LABELS[entry.to]}
              </span>{' '}
              <span className="text-slate-600">
                by {entry.actor?.name ?? (entry.from === null ? 'the customer' : 'the system')}
              </span>
            </p>
            {entry.reason !== '' && <p className="text-slate-700">{entry.reason}</p>}
            <time className="text-xs text-slate-500" dateTime={entry.at}>
              {formatDate(entry.at)}
            </time>
          </li>
        ))}
      </ol>
    </section>
  );
}

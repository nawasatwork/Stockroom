// One order: customer, lines, total, history, and the status changes this member may make.
// The buttons come from the same transition table the API enforces (ADR 0017); if a
// colleague changed the order meanwhile, the API refuses and the page shows the new status.
import {
  ErrorCode,
  formatMoney,
  orderSchema,
  type Order,
  type OrderPayment,
  type OrderStatus,
} from '@stockroom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { OrderStatusBadge } from '../../components/catalogue-ui.tsx';
import { LiveMark } from '../../components/live-mark.tsx';
import { Button, Card, ErrorNotice, Field, Loading, Notice } from '../../components/ui.tsx';
import { api, ApiError } from '../../lib/api.ts';
import { errorMessage } from '../../lib/api-error.ts';
import { holdText, isFinal, ORDER_STATUS_LABELS, TRANSITION_ACTIONS } from '../../lib/orders.ts';
import { orderActions, PAYMENT_STATUS_LABELS, refundAction } from '../../lib/payments.ts';
import { formatDate } from '../sessions-page.tsx';
import { ordersQueryKey, productsQueryKey } from '../../lib/query-keys.ts';
import { useOrg } from './org-layout.tsx';

export const orderQueryKey = (orgId: string, orderId: string) =>
  [...ordersQueryKey(orgId), orderId] as const;

export function OrderPage() {
  const { org, live } = useOrg();
  const { orderId = '' } = useParams();

  const order = useQuery({
    queryKey: orderQueryKey(org.id, orderId),
    queryFn: () =>
      api('GET', `/api/orgs/${org.id}/orders/${encodeURIComponent(orderId)}`, {
        schema: orderSchema,
      }),
    staleTime: 0,
    retry: false,
    // A refund on its way usually settles within seconds; follow it until it does.
    refetchInterval: (query) =>
      query.state.data?.payment?.status === 'refund_pending' ? 5_000 : false,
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
          <LiveMark status={live} />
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
          {o.payment !== null && <PaymentPanel payment={o.payment} />}
          <History order={o} />
        </div>
      </div>
    </div>
  );
}

/** How the order was paid online, with the provider's ids for looking it up there. */
function PaymentPanel({ payment }: { payment: OrderPayment }) {
  const tone =
    payment.status === 'refund_failed'
      ? 'text-rose-700'
      : payment.status === 'refund_pending'
        ? 'text-amber-700'
        : 'text-slate-800';
  return (
    <section className="space-y-2" aria-labelledby="payment-heading">
      <h3 id="payment-heading" className="font-semibold">
        Payment
      </h3>
      <Card className="space-y-1 text-sm">
        <p className={`font-medium ${tone}`}>{PAYMENT_STATUS_LABELS[payment.status]}</p>
        <p className="text-slate-600">
          {payment.provider === 'stripe' ? 'Stripe (test mode)' : 'Demo payments (simulated)'}
        </p>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 pt-1 text-xs text-slate-500">
          <dt>Session</dt>
          <dd className="truncate font-mono" title={payment.sessionId}>
            {payment.sessionId}
          </dd>
          {payment.paymentId !== null && (
            <>
              <dt>Payment</dt>
              <dd className="truncate font-mono">{payment.paymentId}</dd>
            </>
          )}
          {payment.refundId !== null && (
            <>
              <dt>Refund</dt>
              <dd className="truncate font-mono">{payment.refundId}</dd>
            </>
          )}
        </dl>
      </Card>
    </section>
  );
}

function StatusActions({ order }: { order: Order }) {
  const { org, role } = useOrg();
  const queryClient = useQueryClient();
  const [reason, setReason] = useState('');
  const next = orderActions(order, role);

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
      // Someone else changed it, its hold ran out, a refund is already on its way, or the
      // provider refused or didn't answer: show the order as it is now.
      if (
        error instanceof ApiError &&
        (error.code === ErrorCode.INVALID_TRANSITION ||
          error.code === ErrorCode.REFUND_IN_PROGRESS ||
          error.code === ErrorCode.PAYMENT_PROVIDER_ERROR)
      ) {
        await queryClient.invalidateQueries({ queryKey: ordersQueryKey(org.id) });
        await queryClient.invalidateQueries({ queryKey: productsQueryKey(org.id) });
      }
    },
  });

  const done = change.isSuccess && <ChangeResult order={change.data} />;
  const refundPending = order.payment?.status === 'refund_pending' && (
    <Notice>
      Refund requested. The order shows as refunded, and its stock comes back, once the payment
      provider confirms it.
    </Notice>
  );

  if (next.length === 0) {
    // Nothing more this member can do; the confirmation of the last change stays visible.
    return (
      <div className="max-w-2xl space-y-2">
        {done}
        {refundPending}
        {/* Staff on a fulfilled order: a refund is still possible, just not theirs to make. */}
        {orderActions(order, 'owner').length > 0 && (
          <p className="text-sm text-slate-600">
            Only an owner or admin can change this order now.
          </p>
        )}
      </div>
    );
  }

  const conflict =
    change.error instanceof ApiError &&
    (change.error.code === ErrorCode.INVALID_TRANSITION ||
      change.error.code === ErrorCode.REFUND_IN_PROGRESS);
  return (
    <Card className="max-w-2xl">
      <section aria-label="Change status" className="space-y-4">
        {done}
        {refundPending}
        {order.payment?.status === 'refund_failed' && !change.isPending && (
          <Notice tone="warning">
            The last refund failed at the payment provider, so nothing was refunded and the order is
            still paid. You can try again.
          </Notice>
        )}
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
                const label = actionLabel(order, to);
                if (
                  isFinal(to) &&
                  !window.confirm(`${label} #${String(order.number)}? This can't be undone.`)
                ) {
                  return;
                }
                change.mutate(to);
              }}
            >
              {actionLabel(order, to)}
            </Button>
          ))}
        </div>
      </section>
    </Card>
  );
}

/** The button for a change: a refund of an online payment says so. */
function actionLabel(order: Order, to: OrderStatus): string {
  return to === 'refunded' ? refundAction(order) : TRANSITION_ACTIONS[to];
}

/** After a change: done, or (a refund) asked for and waiting, or failed. */
function ChangeResult({ order }: { order: Order }) {
  switch (order.payment?.status) {
    case 'refund_pending':
      return null; // the pending notice says it
    case 'refund_failed':
      return null; // the failure notice says it
    default:
      return (
        <Notice tone="success">
          Order marked {ORDER_STATUS_LABELS[order.status].toLowerCase()}.
        </Notice>
      );
  }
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

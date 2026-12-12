// A customer's order, opened from the private link the checkout gave them
// ("/shop/:slug/order#token=..."). Unlike emailed sign-in links, the token stays in the
// address: it is the customer's only way back to the order (there are no customer
// accounts, and customer emails come in M4). Browsers never send the fragment to a server.
import { customerOrderSchema, formatMoney, type CustomerOrder } from '@stockroom/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation } from 'react-router';
import { OrderStatusBadge } from '../../components/catalogue-ui.tsx';
import { ErrorNotice, Loading, Notice } from '../../components/ui.tsx';
import { api, ApiError } from '../../lib/api.ts';
import { tokenFromHash } from '../../lib/link-token.ts';
import { useShopSlug } from './shop-layout.tsx';

export function CustomerOrderPage() {
  const slug = useShopSlug();
  const token = tokenFromHash(useLocation().hash);
  const order = useQuery({
    queryKey: ['shop', slug, 'order', token],
    enabled: token !== undefined,
    retry: false,
    // Follows the shop marking it paid or sent while the page is open.
    refetchInterval: 60_000,
    queryFn: () =>
      api('POST', `/api/shop/${encodeURIComponent(slug)}/orders/lookup`, {
        body: { token },
        schema: customerOrderSchema,
      }),
  });

  if (token === undefined || (order.error instanceof ApiError && order.error.status === 404)) {
    return (
      <Notice tone="warning">
        This order link isn&apos;t complete or isn&apos;t valid. Open it exactly as you saved it, or
        contact the shop with your order number.
      </Notice>
    );
  }
  if (order.isPending) return <Loading />;
  if (order.isError) return <ErrorNotice error={order.error} />;
  return <OrderDetails order={order.data} slug={slug} />;
}

function OrderDetails({ order, slug }: { order: CustomerOrder; slug: string }) {
  return (
    <div className="space-y-6">
      <div>
        <p className="text-sm text-slate-600">{order.shop.name}</p>
        <h1 className="mt-1 flex flex-wrap items-center gap-3 text-2xl font-semibold tracking-tight">
          Order #{order.number} <OrderStatusBadge status={order.status} />
        </h1>
        <p className="mt-1 text-sm text-slate-600">
          For {order.customer.name} ({order.customer.maskedEmail}), placed{' '}
          {new Date(order.createdAt).toLocaleString()}.
        </p>
      </div>

      <StatusMessage order={order} />

      <Notice>
        Keep this page&apos;s address: it is your private link to this order. Anyone with it can see
        the order, so share it only with the shop.
      </Notice>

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
            {order.lines.map((line, index) => (
              <tr key={index}>
                <td className="px-4 py-3">
                  {line.title === '' ? line.name : `${line.name} (${line.title})`}
                </td>
                <td className="px-4 py-3 text-right tabular-nums">
                  {formatMoney(line.unitPriceMinor, order.currency)}
                </td>
                <td className="px-4 py-3 text-right tabular-nums">{line.quantity}</td>
                <td className="px-4 py-3 text-right tabular-nums">
                  {formatMoney(line.lineTotalMinor, order.currency)}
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
                {formatMoney(order.totalMinor, order.currency)}
              </td>
            </tr>
          </tfoot>
        </table>
      </div>

      <Link className="text-sm text-indigo-600 hover:underline" to={`/shop/${slug}`}>
        Back to the shop
      </Link>
    </div>
  );
}

function StatusMessage({ order }: { order: CustomerOrder }) {
  switch (order.status) {
    case 'pending': {
      const until =
        order.holdUntil === null
          ? ''
          : ` until ${new Date(order.holdUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
      return (
        <Notice tone="success">
          Thank you, your order is placed. Your items are held for you{until}; the shop will contact
          you about payment. If it isn&apos;t paid in time, the order is cancelled.
        </Notice>
      );
    }
    case 'paid':
      return <Notice tone="success">Paid. The shop is preparing your order.</Notice>;
    case 'fulfilled':
      return <Notice tone="success">Your order has been sent or handed over.</Notice>;
    case 'cancelled':
      return (
        <Notice tone="warning">
          This order was cancelled. If its hold ran out before payment, you can order again.
        </Notice>
      );
    case 'refunded':
      return <Notice>This order was refunded.</Notice>;
  }
}

// A customer's order, opened from the private link the checkout gave them
// ("/shop/:slug/order#token=..."). Unlike emailed sign-in links, the token stays in the
// address: there are no customer accounts, so this link (also in the "order received"
// email) is the way back to the order. Browsers never send the fragment to a server.
import { customerOrderSchema, formatMoney, type CustomerOrder } from '@stockroom/shared';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useLocation } from 'react-router';
import { OrderStatusBadge } from '../../components/catalogue-ui.tsx';
import { ShopPanel } from '../../components/shop-ui.tsx';
import { ErrorNotice, Loading, Notice } from '../../components/ui.tsx';
import { api, ApiError } from '../../lib/api.ts';
import { tokenFromHash } from '../../lib/link-token.ts';
import { appPath } from '../../lib/payments.ts';
import { useShopSlug } from './shop-layout.tsx';
import { ShopMessage } from './shop-page.tsx';

/** Back from the payment page, the confirmation usually arrives within seconds. */
const RETURN_POLL_MS = 3_000;
const RETURN_POLL_FOR_MS = 60_000;

export function CustomerOrderPage() {
  const slug = useShopSlug();
  const location = useLocation();
  const token = tokenFromHash(location.hash);
  const returned = (location.state as { returned?: boolean } | null)?.returned === true;
  const [openedAt] = useState(() => Date.now());
  const order = useQuery({
    queryKey: ['shop', slug, 'order', token],
    enabled: token !== undefined,
    retry: false,
    // Follows the payment and the shop's changes while the page is open: every 3 seconds
    // for the first minute after coming back from paying, then every minute.
    refetchInterval: (query) =>
      returned &&
      query.state.data?.status === 'pending' &&
      Date.now() - openedAt < RETURN_POLL_FOR_MS
        ? RETURN_POLL_MS
        : 60_000,
    queryFn: () =>
      api('POST', `/api/shop/${encodeURIComponent(slug)}/orders/lookup`, {
        body: { token },
        schema: customerOrderSchema,
      }),
  });

  if (token === undefined || (order.error instanceof ApiError && order.error.status === 404)) {
    return (
      <ShopMessage>
        <Notice tone="warning">
          This order link isn&apos;t complete or isn&apos;t valid. Open it exactly as you saved it,
          or contact the shop with your order number.
        </Notice>
      </ShopMessage>
    );
  }
  return (
    <ShopMessage>
      {order.isPending ? (
        <Loading />
      ) : order.isError ? (
        <ErrorNotice error={order.error} />
      ) : (
        <OrderDetails order={order.data} slug={slug} />
      )}
    </ShopMessage>
  );
}

function OrderDetails({ order, slug }: { order: CustomerOrder; slug: string }) {
  return (
    <div className="space-y-6">
      <div>
        <p className="text-sm text-slate-600">{order.shop.name}</p>
        <h1 className="mt-1 flex flex-wrap items-center gap-3 text-3xl font-bold tracking-tight">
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

      <ShopPanel className="overflow-x-auto">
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
      </ShopPanel>

      <Link
        className="text-sm font-medium text-brand-700 underline-offset-2 hover:underline"
        to={`/shop/${slug}`}
      >
        Back to the shop
      </Link>
    </div>
  );
}

function StatusMessage({ order }: { order: CustomerOrder }) {
  const payment = order.payment;
  const demo = payment?.provider === 'simulated' ? ' (a demo payment: no real money)' : '';
  if (payment !== null) {
    switch (payment.status) {
      case 'open':
        return order.status === 'pending' ? <PayNow url={payment.url} /> : null;
      case 'expired':
        return (
          <Notice tone="warning">
            The payment window closed before the order was paid, so it was cancelled and its items
            released. Nothing was charged; you can order again.
          </Notice>
        );
      case 'late_refunded':
        return (
          <Notice tone="warning">
            Your payment arrived after this order had been cancelled, so it was refunded in full
            {demo}. You don&apos;t need to do anything; you can order again.
          </Notice>
        );
      case 'refund_pending':
        return <Notice>A refund of your payment is on its way{demo}.</Notice>;
      case 'refunded':
        return <Notice>This order was refunded to your original payment{demo}.</Notice>;
      case 'paid':
      case 'refund_failed':
        // As an order paid in any other way, below.
        break;
    }
  }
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

/** The order is placed and its items reserved; the payment page is still open. */
function PayNow({ url }: { url: string | null }) {
  const inApp = url === null ? null : appPath(url);
  const className =
    'inline-block rounded-control bg-brand-700 px-4 py-2 text-sm font-medium text-white hover:bg-brand-800';
  return (
    <div className="space-y-3">
      <Notice tone="success">
        Your order is placed and your items are reserved. It is confirmed once you pay; if it
        isn&apos;t paid in time, it is cancelled and nothing is charged.
      </Notice>
      {url !== null &&
        (inApp === null ? (
          <a className={className} href={url}>
            Continue to payment
          </a>
        ) : (
          <Link className={className} to={inApp}>
            Continue to payment
          </Link>
        ))}
    </div>
  );
}

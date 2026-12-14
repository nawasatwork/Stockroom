// The two pages around paying online (M3 design note):
//
// - DemoPaymentPage (/shop/:slug/pay/:sessionId): the simulated provider's payment page,
//   standing in for Stripe's on the live demo (ADR 0019). Pay, Decline (like a declined
//   card: try again) or Cancel. No card details, no real money.
// - PaymentReturnPage (/shop/:slug/order/return): where any payment page sends the customer
//   back. It carries no secret, so it opens the order with the token this browser kept when
//   leaving for the payment page.
import {
  ErrorCode,
  formatMoney,
  simulatedActionResponseSchema,
  simulatedSessionSchema,
  type SimulatedAction,
  type SimulatedSession,
} from '@stockroom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link, Navigate, useNavigate, useParams } from 'react-router';
import { Button, Card, ErrorNotice, Loading, Notice } from '../../components/ui.tsx';
import { api, ApiError } from '../../lib/api.ts';
import { appPath, rememberedCheckout, timeLeft } from '../../lib/payments.ts';
import { useShopSlug } from './shop-layout.tsx';

export function DemoPaymentPage() {
  const slug = useShopSlug();
  const { sessionId = '' } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [declined, setDeclined] = useState(false);
  const path = `/api/shop/${encodeURIComponent(slug)}/payments/simulated/${encodeURIComponent(sessionId)}`;
  const queryKey = ['shop', slug, 'demo-payment', sessionId];

  const session = useQuery({
    queryKey,
    queryFn: () => api('GET', path, { schema: simulatedSessionSchema }),
    retry: false,
  });

  const act = useMutation({
    mutationFn: (action: SimulatedAction) =>
      api('POST', `${path}/${action}`, { schema: simulatedActionResponseSchema }),
    onMutate: () => {
      setDeclined(false);
    },
    onSuccess: async ({ outcome, session: updated }) => {
      queryClient.setQueryData(queryKey, updated);
      if (outcome === 'declined') {
        setDeclined(true);
        return;
      }
      await navigate(returnPath(updated, slug));
    },
    onError: async (error) => {
      // Closed meanwhile: show the page as it is now.
      if (error instanceof ApiError && error.code === ErrorCode.PAYMENT_WINDOW_CLOSED) {
        await queryClient.invalidateQueries({ queryKey });
      }
    },
  });

  if (session.isPending) return <Loading />;
  if (session.isError) {
    return session.error instanceof ApiError && session.error.status === 404 ? (
      <Notice tone="warning">This payment page doesn&apos;t exist.</Notice>
    ) : (
      <ErrorNotice error={session.error} />
    );
  }

  const s = session.data;
  const currency = s.currency;
  return (
    <div className="mx-auto max-w-lg space-y-6">
      <div>
        <p className="text-sm text-slate-600">{s.shop.name}</p>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight">Demo payment</h1>
      </div>

      <Notice>
        This is Stockroom&apos;s demo payment page: no card, no real money. A real shop would show
        Stripe&apos;s payment page here; the rest of the flow is the same.
      </Notice>

      <Card className="space-y-4">
        <table className="w-full text-sm">
          <caption className="sr-only">What you are paying for</caption>
          <tbody className="divide-y divide-slate-100">
            {s.lines.map((line, index) => (
              <tr key={index}>
                <td className="py-2">
                  {line.name} × {line.quantity}
                </td>
                <td className="py-2 text-right tabular-nums">
                  {formatMoney(line.amountMinor, currency)}
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t border-slate-200 font-semibold">
              <td className="pt-3">Total</td>
              <td className="pt-3 text-right tabular-nums">
                {formatMoney(s.amountMinor, currency)}
              </td>
            </tr>
          </tfoot>
        </table>

        {s.status === 'open' && (
          <>
            <Countdown expiresAt={s.expiresAt} />
            {declined && (
              <Notice tone="warning">
                Declined, as a card can be. Nothing was charged: try again, or cancel.
              </Notice>
            )}
            <ErrorNotice error={act.error} />
            <div className="flex flex-wrap gap-2">
              <Button
                disabled={act.isPending}
                onClick={() => {
                  act.mutate('pay');
                }}
              >
                Pay {formatMoney(s.amountMinor, currency)}
              </Button>
              <Button
                tone="secondary"
                disabled={act.isPending}
                onClick={() => {
                  act.mutate('decline');
                }}
              >
                Decline
              </Button>
              <Button
                tone="danger"
                disabled={act.isPending}
                onClick={() => {
                  act.mutate('cancel');
                }}
              >
                Cancel payment
              </Button>
            </div>
            <p className="text-xs text-slate-500">
              Decline acts like a declined card; Cancel closes this page and cancels the order.
            </p>
          </>
        )}
        {s.status === 'complete' && (
          <Notice tone="success">
            Paid.{' '}
            <Link className="font-medium underline" to={returnPath(s, slug)}>
              Back to your order
            </Link>
          </Notice>
        )}
        {s.status === 'expired' && (
          <Notice tone="warning">
            This payment page has closed, so it can no longer be paid. Nothing was charged.{' '}
            <Link className="font-medium underline" to={returnPath(s, slug)}>
              Back to your order
            </Link>
          </Notice>
        )}
      </Card>
    </div>
  );
}

/** "Closes in 29:41", ticking every second. */
function Countdown({ expiresAt }: { expiresAt: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, []);
  return (
    <p className="text-sm text-slate-600">
      This page closes in{' '}
      <span className="font-medium tabular-nums">{timeLeft(expiresAt, now)}</span>.
    </p>
  );
}

/** The return page, inside this app: the session's own return URL, or the shop's. */
function returnPath(session: SimulatedSession, slug: string): string {
  return appPath(session.returnUrl) ?? `/shop/${encodeURIComponent(slug)}/order/return`;
}

export function PaymentReturnPage() {
  const slug = useShopSlug();
  const [token] = useState(() => rememberedCheckout(slug));
  if (token !== null) {
    return (
      <Navigate
        replace
        to={{ pathname: `/shop/${encodeURIComponent(slug)}/order`, hash: `token=${token}` }}
        state={{ returned: true }}
      />
    );
  }
  return (
    <div className="max-w-2xl space-y-4">
      <h1 className="text-2xl font-semibold tracking-tight">Back from the payment page</h1>
      <Notice tone="warning">
        This browser doesn&apos;t have your order&apos;s link, so it can&apos;t show the order here.
        Open the order link you saved at checkout (it ends in <code>#token=…</code>) to see whether
        the payment went through. The link is never sent to the payment page, which is why it
        can&apos;t come back from there.
      </Notice>
      <Link className="text-sm text-indigo-600 hover:underline" to={`/shop/${slug}`}>
        Back to the shop
      </Link>
    </div>
  );
}

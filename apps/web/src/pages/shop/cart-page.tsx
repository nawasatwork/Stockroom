// The cart and checkout. Placing the order reserves the stock for 40 minutes (ADR 0021);
// if something sold out meanwhile, the API names the lines and the page shows it on them.
// With payments on, the customer then goes to the payment page (Stripe's, or the demo's).
import {
  checkoutRequestSchema,
  checkoutResponseSchema,
  CHECKOUT_MAX_LINE_QUANTITY,
  ErrorCode,
  formatMoney,
  PAYMENT_WINDOW_MINUTES,
  type CheckoutRequest,
  type Currency,
} from '@stockroom/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type SubmitEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { Button, ErrorNotice, Field, Loading, Notice } from '../../components/ui.tsx';
import { api, ApiError } from '../../lib/api.ts';
import { fieldErrors } from '../../lib/api-error.ts';
import {
  cartTotal,
  removeFromCart,
  setCartQuantity,
  useCart,
  type CartLine,
} from '../../lib/cart.ts';
import { lineErrors } from '../../lib/orders.ts';
import { appPath, rememberCheckout } from '../../lib/payments.ts';
import { ShopUnavailable, shopProductsQueryKey } from './shop-page.tsx';
import { useShop } from './shop-layout.tsx';

export function CartPage() {
  const { slug, shop } = useShop();
  const { lines, update } = useCart(slug);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [errors, setErrors] = useState<Record<string, string>>({});

  const place = useMutation({
    mutationFn: (body: CheckoutRequest) =>
      api('POST', `/api/shop/${encodeURIComponent(slug)}/checkout`, {
        body,
        schema: checkoutResponseSchema,
      }),
    onSuccess: async ({ token, payment }) => {
      update(() => []);
      await queryClient.invalidateQueries({ queryKey: shopProductsQueryKey(slug) });
      if (payment !== null) {
        // Off to pay. The payment page returns to a page without the token, so this
        // browser keeps it to find the order again (M3 design note).
        rememberCheckout(slug, token);
        const inApp = appPath(payment.url);
        if (inApp === null) window.location.assign(payment.url);
        else await navigate(inApp);
        return;
      }
      // The token stays in the fragment: browsers never send it to a server, and the
      // address is the customer's way back to the order.
      await navigate({ pathname: '../order', hash: `token=${token}` }, { relative: 'path' });
    },
  });

  if (shop.isPending) return <Loading />;
  if (shop.isError) return <ShopUnavailable error={shop.error} />;

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const parsed = checkoutRequestSchema.safeParse({
      customer: { name: form.get('name'), email: form.get('email') },
      lines: lines.map(({ variantId, quantity }) => ({ variantId, quantity })),
    });
    if (!parsed.success) {
      const found: Record<string, string> = {};
      for (const issue of parsed.error.issues) found[issue.path.join('.')] ??= issue.message;
      setErrors(found);
      return;
    }
    setErrors({});
    place.mutate(parsed.data);
  }

  const fromApi = fieldErrors(place.error);
  const shown: Record<string, string | undefined> = { ...fromApi, ...errors };
  const perLine = lineErrors(lines, fromApi);
  const code = place.error instanceof ApiError ? place.error.code : undefined;

  return (
    <div className="space-y-6">
      <div>
        <Link className="text-sm text-slate-600 hover:underline" to={`/shop/${slug}`}>
          ← Continue shopping
        </Link>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight">Your cart</h1>
      </div>

      {lines.length === 0 ? (
        <p className="rounded-panel border border-dashed border-slate-300 bg-white px-6 py-10 text-center text-sm text-slate-600">
          Your cart is empty.
        </p>
      ) : (
        <form className="space-y-8" onSubmit={submit} noValidate aria-label="Checkout">
          <section className="space-y-3">
            {code === ErrorCode.OUT_OF_STOCK ? (
              <Notice tone="warning">
                Some items no longer have enough stock. Nothing was reserved; change the quantities
                below and try again.
              </Notice>
            ) : (
              Object.keys(perLine).length === 0 && <ErrorNotice error={place.error} />
            )}
            {shown.lines !== undefined && <Notice tone="warning">{shown.lines}</Notice>}
            <CartLines
              lines={lines}
              currency={shop.data.currency}
              errors={perLine}
              update={update}
            />
            <p className="text-xs text-slate-600">
              Up to {CHECKOUT_MAX_LINE_QUANTITY} of each item. Prices and stock are confirmed when
              you place the order.
            </p>
          </section>

          <section className="max-w-md space-y-4">
            <h2 className="font-semibold">Your details</h2>
            <Field label="Name" name="name" autoComplete="name" error={shown['customer.name']} />
            <Field
              label="Email"
              name="email"
              type="email"
              autoComplete="email"
              error={shown['customer.email']}
              hint="So the shop can contact you about payment and delivery."
            />
          </section>

          <div className="space-y-2">
            <Button type="submit" disabled={place.isPending}>
              {place.isPending
                ? 'Placing order…'
                : shop.data.payments === null
                  ? 'Place order'
                  : 'Place order and pay'}
            </Button>
            <p className="text-xs text-slate-600">
              {shop.data.payments === null
                ? 'Your items are held for 40 minutes after you order. The shop will contact you about payment.'
                : `Your items are reserved while you pay. The payment page stays open for ${String(PAYMENT_WINDOW_MINUTES)} minutes.`}
            </p>
          </div>
        </form>
      )}
    </div>
  );
}

function CartLines({
  lines,
  currency,
  errors,
  update,
}: {
  lines: CartLine[];
  currency: Currency;
  errors: Record<string, string>;
  update: (change: (current: CartLine[]) => CartLine[]) => void;
}) {
  return (
    <div className="overflow-x-auto rounded-panel border border-slate-200 bg-white shadow-panel">
      <table className="w-full text-sm">
        <thead className="bg-slate-50 text-left text-slate-600">
          <tr>
            <th className="px-4 py-3 font-medium">Item</th>
            <th className="px-4 py-3 text-right font-medium">Price</th>
            <th className="px-4 py-3 font-medium">Quantity</th>
            <th className="px-4 py-3 text-right font-medium">Total</th>
            <th className="px-4 py-3" />
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-200">
          {lines.map((line) => {
            const error = errors[line.variantId];
            const id = `quantity-${line.variantId}`;
            return (
              <tr key={line.variantId}>
                <td className="px-4 py-3">{line.label}</td>
                <td className="px-4 py-3 text-right tabular-nums">
                  {formatMoney(line.unitPriceMinor, currency)}
                </td>
                <td className="px-4 py-3">
                  <label htmlFor={id} className="sr-only">
                    Quantity of {line.label}
                  </label>
                  <input
                    id={id}
                    type="number"
                    min={1}
                    max={CHECKOUT_MAX_LINE_QUANTITY}
                    step={1}
                    value={line.quantity}
                    aria-invalid={error !== undefined}
                    aria-describedby={error !== undefined ? `${id}-error` : undefined}
                    onChange={(event) => {
                      const quantity = Number(event.target.value);
                      update((current) => setCartQuantity(current, line.variantId, quantity));
                    }}
                    className="w-20 rounded-control border border-slate-300 px-2 py-1 text-sm aria-invalid:border-rose-400"
                  />
                  {error !== undefined && (
                    <p id={`${id}-error`} className="mt-1 text-xs text-rose-700">
                      {error}
                    </p>
                  )}
                </td>
                <td className="px-4 py-3 text-right tabular-nums">
                  {formatMoney(line.unitPriceMinor * line.quantity, currency)}
                </td>
                <td className="px-4 py-3 text-right">
                  <button
                    type="button"
                    aria-label={`Remove ${line.label}`}
                    className="rounded px-2 py-1 text-xs font-medium text-rose-700 ring-1 ring-rose-200 ring-inset hover:bg-rose-50"
                    onClick={() => {
                      update((current) => removeFromCart(current, line.variantId));
                    }}
                  >
                    Remove
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
        <tfoot>
          <tr className="border-t border-slate-200 font-semibold">
            <td className="px-4 py-3" colSpan={3}>
              Total
            </td>
            <td className="px-4 py-3 text-right tabular-nums">
              {formatMoney(cartTotal(lines), currency)}
            </td>
            <td />
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

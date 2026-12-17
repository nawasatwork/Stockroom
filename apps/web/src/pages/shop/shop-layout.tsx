// The public shop's frame (M2 design note, "Public shop"). Apart from the dashboard: no
// sign-in menu and no call to /api/me, so a customer's visit never touches sessions.
import { shopSchema, type PaymentProviderName } from '@stockroom/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, Outlet, useParams } from 'react-router';
import { api } from '../../lib/api.ts';
import { cartCount, useCart } from '../../lib/cart.ts';

export const shopQueryKey = (slug: string) => ['shop', slug] as const;

/** The shop from the URL. 404 when it is closed or doesn't exist (the API can't tell). */
export function useShop() {
  const slug = useShopSlug();
  const shop = useQuery({
    queryKey: shopQueryKey(slug),
    queryFn: () => api('GET', `/api/shop/${encodeURIComponent(slug)}`, { schema: shopSchema }),
    retry: false,
  });
  return { slug, shop };
}

/** What the footer says about paying in this shop (ADR 0019). */
function paymentNote(provider: PaymentProviderName | undefined): string {
  switch (provider) {
    case 'simulated':
      return 'Payments are simulated: no card is asked for and no real money moves.';
    case 'stripe':
      return 'Payments run on Stripe in test mode: no real money moves (test card 4242 4242 4242 4242).';
    case undefined:
      return 'There is no online payment: the shop arranges payment with you.';
  }
}

export function useShopSlug(): string {
  return useParams().slug ?? '';
}

export function ShopLayout() {
  const { slug, shop } = useShop();
  const { lines } = useCart(slug);
  const count = cartCount(lines);

  return (
    <div className="flex min-h-screen flex-col">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-6 py-4">
          <Link to={`/shop/${slug}`} className="text-lg font-semibold tracking-tight">
            {shop.data?.name ?? 'Shop'}
          </Link>
          {shop.isSuccess && (
            <Link
              to={`/shop/${slug}/cart`}
              className="rounded-control px-3 py-1.5 text-sm font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50"
            >
              Cart{count > 0 && ` (${String(count)})`}
            </Link>
          )}
        </div>
      </header>
      <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">
        <Outlet />
      </main>
      <footer className="border-t border-slate-200 py-6 text-center text-xs text-slate-600">
        Runs on{' '}
        <Link to="/" className="underline">
          Stockroom
        </Link>
        , a portfolio project. {paymentNote(shop.data?.payments?.provider)}
      </footer>
    </div>
  );
}

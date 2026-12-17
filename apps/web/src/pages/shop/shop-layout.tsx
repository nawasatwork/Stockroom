// The public shop's frame (M2 design note, "Public shop"), in the "Market" look (M5, PR 6).
// Apart from the dashboard: no sign-in menu and no call to /api/me, so a customer's visit
// never touches sessions. Each page sets its own width, so a band can run edge to edge.
import { shopSchema, type PaymentProviderName } from '@stockroom/shared';
import { useQuery } from '@tanstack/react-query';
import { Link, Outlet, useParams } from 'react-router';
import { api } from '../../lib/api.ts';
import { cartCount, useCart } from '../../lib/cart.ts';
import { SHOP_WIDTH } from '../../components/shop-ui.tsx';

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

  // White, not the dashboard's grey: a shop is a place to look at things.
  return (
    <div className="flex min-h-screen flex-col bg-white">
      <header className="bg-brand-900 text-white">
        <div className={`${SHOP_WIDTH} flex items-center justify-between gap-3 py-3`}>
          <Link
            to={`/shop/${slug}`}
            className="min-w-0 truncate text-xl font-bold focus-visible:outline-white"
          >
            {shop.data?.name ?? 'Shop'}
          </Link>
          {shop.isSuccess && (
            <Link
              to={`/shop/${slug}/cart`}
              className="inline-flex min-h-11 shrink-0 items-center gap-2 rounded-full bg-white px-4 text-[0.9375rem] font-semibold text-brand-900 hover:bg-brand-50 focus-visible:outline-white"
            >
              Cart
              {/* Heard as "Cart 2 items": what it shows, then what the number is (WCAG 2.5.3). */}
              {count > 0 && (
                <span className="rounded-full bg-brand-700 px-2 text-xs leading-5 text-white tabular-nums">
                  {count}
                  <span className="sr-only">{count === 1 ? ' item' : ' items'}</span>
                </span>
              )}
            </Link>
          )}
        </div>
      </header>
      <main className="flex-1">
        <Outlet />
      </main>
      <footer className="border-t border-slate-200 py-6 text-center text-xs text-slate-600">
        <p className={SHOP_WIDTH}>
          Runs on{' '}
          <Link to="/" className="underline underline-offset-2">
            Stockroom
          </Link>
          , a portfolio project. {paymentNote(shop.data?.payments?.provider)}
        </p>
      </footer>
    </div>
  );
}

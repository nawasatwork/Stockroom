// The shop's front page: its active products, searchable, with "Add to cart". The "Market"
// look (M5, PR 6): a green band with the search, then round pictures in a grid.
import {
  formatMoney,
  shopProductsResponseSchema,
  type Availability,
  type Currency,
  type ShopProduct,
} from '@stockroom/shared';
import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query';
import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { ProductPicture, SHOP_INPUT, SHOP_WIDTH, ShopButton } from '../../components/shop-ui.tsx';
import { ErrorNotice, Loading, Notice } from '../../components/ui.tsx';
import { api, ApiError } from '../../lib/api.ts';
import { addToCart, useCart } from '../../lib/cart.ts';
import { useShop } from './shop-layout.tsx';

export const shopProductsQueryKey = (slug: string) => ['shop', slug, 'products'] as const;

export function ShopPage() {
  const { slug, shop } = useShop();
  const [typed, setTyped] = useState('');
  const [q, setQ] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => {
      setQ(typed.trim());
    }, 300);
    return () => {
      clearTimeout(timer);
    };
  }, [typed]);

  const products = useInfiniteQuery({
    queryKey: [...shopProductsQueryKey(slug), q],
    enabled: shop.isSuccess,
    placeholderData: keepPreviousData,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ limit: '24' });
      if (q !== '') params.set('q', q);
      if (pageParam !== undefined) params.set('cursor', pageParam);
      return api('GET', `/api/shop/${encodeURIComponent(slug)}/products?${params.toString()}`, {
        schema: shopProductsResponseSchema,
      });
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });

  if (shop.isPending)
    return (
      <ShopMessage>
        <Loading />
      </ShopMessage>
    );
  if (shop.isError) {
    return (
      <ShopMessage>
        <ShopUnavailable error={shop.error} />
      </ShopMessage>
    );
  }

  const items = products.data?.pages.flatMap((page) => page.products) ?? [];
  return (
    <>
      <section className="border-b border-brand-100 bg-brand-50">
        <div className={`${SHOP_WIDTH} flex flex-wrap items-end justify-between gap-5 py-9`}>
          <div className="max-w-xl">
            <h1 className="text-4xl font-bold tracking-tight text-balance">{shop.data.name}</h1>
            <p className="mt-2 text-slate-700">
              {shop.data.payments === null
                ? 'Order here and the shop arranges payment with you.'
                : 'Order here and pay online. No account needed.'}
            </p>
          </div>
          <div className="w-full sm:w-80">
            <label htmlFor="shop-search" className="sr-only">
              Search products
            </label>
            <input
              id="shop-search"
              type="search"
              value={typed}
              onChange={(event) => {
                setTyped(event.target.value);
              }}
              placeholder="Search products"
              className={`w-full ${SHOP_INPUT}`}
            />
          </div>
        </div>
      </section>

      <div className={`${SHOP_WIDTH} space-y-8 py-8`}>
        {products.isPending ? (
          <Loading />
        ) : products.isError ? (
          <ErrorNotice error={products.error} />
        ) : items.length === 0 ? (
          <p className="rounded-picture border border-dashed border-slate-300 px-6 py-12 text-center text-slate-600">
            {q === '' ? 'Nothing for sale yet. Check back soon.' : `Nothing matches "${q}".`}
          </p>
        ) : (
          <ul className="grid gap-x-5 gap-y-8 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {items.map((product) => (
              <li key={product.id}>
                <ProductCard slug={slug} product={product} currency={shop.data.currency} />
              </li>
            ))}
          </ul>
        )}

        {products.hasNextPage && (
          <div className="text-center">
            <ShopButton
              tone="secondary"
              disabled={products.isFetchingNextPage}
              onClick={() => {
                void products.fetchNextPage();
              }}
            >
              {products.isFetchingNextPage ? 'Loading…' : 'Load more'}
            </ShopButton>
          </div>
        )}
      </div>
    </>
  );
}

/** A page of the shop that is only a message: at the shop's width, with room around it. */
export function ShopMessage({ children }: { children: ReactNode }) {
  return <div className={`${SHOP_WIDTH} py-10`}>{children}</div>;
}

/** A closed shop and a mistyped address look the same, on purpose (the API can't tell). */
export function ShopUnavailable({ error }: { error: unknown }) {
  if (error instanceof ApiError && error.status === 404) {
    return (
      <Notice>
        This shop doesn&apos;t exist or isn&apos;t open right now. Check the address, or try again
        later.
      </Notice>
    );
  }
  return <ErrorNotice error={error} />;
}

function ProductCard({
  slug,
  product,
  currency,
}: {
  slug: string;
  product: ShopProduct;
  currency: Currency;
}) {
  const { update } = useCart(slug);
  const [variantId, setVariantId] = useState(product.variants[0]?.id ?? '');
  const [added, setAdded] = useState(false);
  const variant = product.variants.find((v) => v.id === variantId) ?? product.variants[0];
  const selectId = `variant-${product.id}`;
  const soldOut = variant?.availability.state === 'sold_out';

  return (
    <article aria-label={product.name} className="flex h-full flex-col gap-2.5">
      <ProductPicture id={product.id} name={product.name} url={product.images[0]?.url} />
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="font-semibold">{product.name}</h2>
        {variant !== undefined && (
          <span className="shrink-0 font-bold tabular-nums">
            {formatMoney(variant.priceMinor, currency)}
          </span>
        )}
      </div>
      {product.description !== '' && (
        <p className="line-clamp-2 text-sm text-slate-600">{product.description}</p>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        {product.variants.length > 1 && (
          <>
            <label htmlFor={selectId} className="sr-only">
              Option
            </label>
            <select
              id={selectId}
              value={variantId}
              onChange={(event) => {
                setVariantId(event.target.value);
                setAdded(false);
              }}
              className="min-h-10 rounded-full border border-slate-300 bg-white px-4 py-1.5 text-sm"
            >
              {product.variants.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.title === '' ? 'Standard' : v.title}
                </option>
              ))}
            </select>
          </>
        )}
        {variant !== undefined && <AvailabilityText availability={variant.availability} />}
      </div>
      {variant !== undefined && (
        <ShopButton
          className="mt-auto w-full"
          tone={soldOut ? 'quiet' : 'primary'}
          // A screen reader hears which product. The name starts with the words on the
          // button, so voice control ("click Add to cart") finds it too (WCAG 2.5.3).
          aria-label={`${soldOut ? 'Sold out' : 'Add to cart'}: ${product.name}`}
          disabled={soldOut}
          onClick={() => {
            update((lines) => addToCart(lines, product, variant));
            setAdded(true);
          }}
        >
          {soldOut ? 'Sold out' : 'Add to cart'}
        </ShopButton>
      )}
      {added && (
        <p role="status" className="text-sm text-brand-800">
          Added.{' '}
          <Link to={`/shop/${slug}/cart`} className="font-medium underline underline-offset-2">
            View cart
          </Link>
        </p>
      )}
    </article>
  );
}

function AvailabilityText({ availability }: { availability: Availability }) {
  switch (availability.state) {
    case 'in_stock':
      return <p className="text-sm font-medium text-brand-700">In stock</p>;
    case 'low':
      return <p className="text-sm font-medium text-amber-700">Only {availability.left} left</p>;
    case 'sold_out':
      return <p className="text-sm font-medium text-slate-600">Sold out</p>;
  }
}

// The shop's front page: its active products, searchable, with "Add to cart".
import {
  formatMoney,
  shopProductsResponseSchema,
  type Availability,
  type Currency,
  type ShopProduct,
} from '@stockroom/shared';
import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { Button, ErrorNotice, Loading, Notice } from '../../components/ui.tsx';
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

  if (shop.isPending) return <Loading />;
  if (shop.isError) return <ShopUnavailable error={shop.error} />;

  const items = products.data?.pages.flatMap((page) => page.products) ?? [];
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <h1 className="text-2xl font-semibold tracking-tight">{shop.data.name}</h1>
        <div>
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
            className="block w-64 rounded-control border border-slate-300 px-3 py-2 text-sm"
          />
        </div>
      </div>

      {products.isPending ? (
        <Loading />
      ) : products.isError ? (
        <ErrorNotice error={products.error} />
      ) : items.length === 0 ? (
        <p className="rounded-panel border border-dashed border-slate-300 bg-white px-6 py-10 text-center text-sm text-slate-600">
          {q === '' ? 'Nothing for sale yet. Check back soon.' : `Nothing matches "${q}".`}
        </p>
      ) : (
        <ul className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
          {items.map((product) => (
            <li key={product.id}>
              <ProductCard slug={slug} product={product} currency={shop.data.currency} />
            </li>
          ))}
        </ul>
      )}

      {products.hasNextPage && (
        <Button
          tone="secondary"
          disabled={products.isFetchingNextPage}
          onClick={() => {
            void products.fetchNextPage();
          }}
        >
          {products.isFetchingNextPage ? 'Loading…' : 'Load more'}
        </Button>
      )}
    </div>
  );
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
  const image = product.images[0];
  const selectId = `variant-${product.id}`;

  return (
    <article
      aria-label={product.name}
      className="flex h-full flex-col overflow-hidden rounded-panel border border-slate-200 bg-white shadow-panel"
    >
      {image === undefined ? (
        <div className="aspect-square bg-slate-100" aria-hidden="true" />
      ) : (
        <img src={image.url} alt="" className="aspect-square w-full object-cover" loading="lazy" />
      )}
      <div className="flex flex-1 flex-col gap-3 p-4">
        <div>
          <h2 className="font-semibold">{product.name}</h2>
          {product.description !== '' && (
            <p className="mt-1 line-clamp-3 text-sm text-slate-600">{product.description}</p>
          )}
        </div>
        {product.variants.length > 1 && (
          <div>
            <label htmlFor={selectId} className="block text-xs font-medium text-slate-600">
              Option
            </label>
            <select
              id={selectId}
              value={variantId}
              onChange={(event) => {
                setVariantId(event.target.value);
                setAdded(false);
              }}
              className="mt-1 block w-full rounded-control border border-slate-300 px-2 py-1.5 text-sm"
            >
              {product.variants.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.title === '' ? 'Standard' : v.title}
                </option>
              ))}
            </select>
          </div>
        )}
        {variant !== undefined && (
          <div className="mt-auto flex items-end justify-between gap-3">
            <div>
              <p className="font-semibold tabular-nums">
                {formatMoney(variant.priceMinor, currency)}
              </p>
              <AvailabilityText availability={variant.availability} />
            </div>
            <Button
              aria-label={`Add ${product.name} to cart`}
              disabled={variant.availability.state === 'sold_out'}
              onClick={() => {
                update((lines) => addToCart(lines, product, variant));
                setAdded(true);
              }}
            >
              Add to cart
            </Button>
          </div>
        )}
        {added && (
          <p role="status" className="text-xs text-emerald-700">
            Added.{' '}
            <Link to={`/shop/${slug}/cart`} className="underline">
              View cart
            </Link>
          </p>
        )}
      </div>
    </article>
  );
}

function AvailabilityText({ availability }: { availability: Availability }) {
  switch (availability.state) {
    case 'in_stock':
      return <p className="text-xs text-emerald-700">In stock</p>;
    case 'low':
      return <p className="text-xs text-amber-700">Only {availability.left} left</p>;
    case 'sold_out':
      return <p className="text-xs text-slate-600">Sold out</p>;
  }
}

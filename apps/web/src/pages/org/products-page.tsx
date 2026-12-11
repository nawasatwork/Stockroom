// The shop's products: search, filters and sort live in the URL, so a filtered list can
// be bookmarked; pages load with the API's cursors ("Load more"), never page numbers.
import { productsResponseSchema } from '@stockroom/shared';
import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { SelectField, StatusBadge, StockText } from '../../components/catalogue-ui.tsx';
import { Button, ErrorNotice, LinkButton, Loading } from '../../components/ui.tsx';
import { api } from '../../lib/api.ts';
import {
  canEditCatalogue,
  filtersFromSearch,
  priceRange,
  productsApiQuery,
  stockSummary,
  withFilter,
  type ProductFilters,
} from '../../lib/catalogue.ts';
import { useOrg } from './org-layout.tsx';
import { Thumbnail } from './product-images.tsx';

export const productsQueryKey = (orgId: string) => ['org', orgId, 'products'] as const;

export function ProductsPage() {
  const { org, role } = useOrg();
  const [search, setSearch] = useSearchParams();
  const filters = filtersFromSearch(search);

  // The search box updates the URL (and so the request) once typing pauses.
  const [typed, setTyped] = useState(filters.q);
  // The URL can also change from outside (Back, a bookmark): then the box follows it.
  const [urlQ, setUrlQ] = useState(filters.q);
  if (filters.q !== urlQ) {
    setUrlQ(filters.q);
    if (typed.trim() !== filters.q) setTyped(filters.q);
  }
  useEffect(() => {
    const q = typed.trim();
    if (q === filters.q) return;
    const timer = setTimeout(() => {
      setSearch((current) => withFilter(current, 'q', q), { replace: true });
    }, 300);
    return () => {
      clearTimeout(timer);
    };
  }, [typed, filters.q, setSearch]);

  function setFilter(name: keyof ProductFilters, value: string) {
    setSearch((current) => withFilter(current, name, value), { replace: true });
  }

  const products = useInfiniteQuery({
    queryKey: [...productsQueryKey(org.id), filters],
    // Colleagues change the catalogue and stock: check again whenever the tab opens.
    staleTime: 0,
    // While a new filter loads, keep showing the old list instead of a blank page.
    placeholderData: keepPreviousData,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      api('GET', `/api/orgs/${org.id}/products?${productsApiQuery(filters, pageParam)}`, {
        schema: productsResponseSchema,
      }),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });

  const filtered = filters.q !== '' || filters.status !== '' || filters.stock !== '';
  const list = products.data?.pages.flatMap((page) => page.products) ?? [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-56 flex-1">
          <label htmlFor="product-search" className="block text-sm font-medium text-slate-700">
            Search
          </label>
          <input
            id="product-search"
            type="search"
            value={typed}
            onChange={(event) => {
              setTyped(event.target.value);
            }}
            placeholder="Name or SKU"
            className="mt-1 block w-full rounded-md border border-slate-300 px-3 py-2 text-sm"
          />
        </div>
        <SelectField
          label="Status"
          name="status"
          value={filters.status}
          onChange={(e) => {
            setFilter('status', e.target.value);
          }}
        >
          <option value="">Any</option>
          <option value="active">Active</option>
          <option value="draft">Draft</option>
          <option value="archived">Archived</option>
        </SelectField>
        <SelectField
          label="Stock"
          name="stock"
          value={filters.stock}
          onChange={(e) => {
            setFilter('stock', e.target.value);
          }}
        >
          <option value="">Any</option>
          <option value="in">In stock</option>
          <option value="low">Low stock</option>
          <option value="out">Out of stock</option>
        </SelectField>
        <SelectField
          label="Sort"
          name="sort"
          value={filters.sort}
          onChange={(e) => {
            setFilter('sort', e.target.value);
          }}
        >
          <option value="newest">Newest first</option>
          <option value="name">Name</option>
        </SelectField>
        {canEditCatalogue(role) && <LinkButton to="new">New product</LinkButton>}
      </div>

      {products.isPending ? (
        <Loading />
      ) : products.isError ? (
        <ErrorNotice error={products.error} />
      ) : list.length === 0 ? (
        <p className="rounded-lg border border-dashed border-slate-300 bg-white px-6 py-10 text-center text-sm text-slate-600">
          {filtered
            ? 'No products match these filters.'
            : canEditCatalogue(role)
              ? 'No products yet. Add the first one with "New product".'
              : 'No products yet. An owner or admin can add them.'}
        </p>
      ) : (
        <table className="w-full overflow-hidden rounded-lg border border-slate-200 bg-white text-sm">
          <thead className="bg-slate-50 text-left text-slate-600">
            <tr>
              <th className="px-4 py-3 font-medium">Product</th>
              <th className="px-4 py-3 font-medium">Status</th>
              <th className="px-4 py-3 font-medium">Price</th>
              <th className="px-4 py-3 font-medium">Stock</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200">
            {list.map((product) => {
              const active = product.variants.filter((v) => !v.archived);
              return (
                <tr key={product.id}>
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-3">
                      <Thumbnail product={product} />
                      <div>
                        <Link
                          className="font-medium text-indigo-700 hover:underline"
                          to={product.id}
                        >
                          {product.name}
                        </Link>
                        <p className="text-xs text-slate-500">
                          {active.length === 1
                            ? active[0]?.sku
                            : `${String(active.length)} variants`}
                        </p>
                      </div>
                    </div>
                  </td>
                  <td className="px-4 py-3">
                    <StatusBadge status={product.status} />
                  </td>
                  <td className="px-4 py-3">{priceRange(product, org.currency)}</td>
                  <td className="px-4 py-3">
                    <StockText {...stockSummary(product)} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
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

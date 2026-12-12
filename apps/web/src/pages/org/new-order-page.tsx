// Entering a phone or email order: find products, add them, set quantities, and place the
// order. Placing it reserves the stock (ADR 0016); if something ran out meanwhile, the API
// says which lines and the page shows it on them.
import {
  createOrderRequestSchema,
  ErrorCode,
  formatMoney,
  orderSchema,
  productsResponseSchema,
  type Currency,
  type CreateOrderRequest,
  type Product,
  type Variant,
} from '@stockroom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type SubmitEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { Button, Card, ErrorNotice, Field, Loading, Notice } from '../../components/ui.tsx';
import { api, ApiError } from '../../lib/api.ts';
import { fieldErrors } from '../../lib/api-error.ts';
import {
  addToDraft,
  draftRequestLines,
  draftTotal,
  lineErrors,
  removeFromDraft,
  setDraftQuantity,
  variantLabel,
  type DraftLine,
} from '../../lib/orders.ts';
import { orderQueryKey } from './order-page.tsx';
import { ordersQueryKey } from './orders-page.tsx';
import { useOrg } from './org-layout.tsx';
import { productsQueryKey } from './products-page.tsx';

export function NewOrderPage() {
  const { org } = useOrg();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [lines, setLines] = useState<DraftLine[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const place = useMutation({
    mutationFn: (body: CreateOrderRequest) =>
      api('POST', `/api/orgs/${org.id}/orders`, { body, schema: orderSchema }),
    onSuccess: async (order) => {
      queryClient.setQueryData(orderQueryKey(org.id, order.id), order);
      await queryClient.invalidateQueries({ queryKey: ordersQueryKey(org.id) });
      await queryClient.invalidateQueries({ queryKey: productsQueryKey(org.id) });
      await navigate(`../${order.id}`, { relative: 'path' });
    },
  });

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const typedEmail = form.get('email');
    const email = typeof typedEmail === 'string' ? typedEmail.trim() : '';
    const parsed = createOrderRequestSchema.safeParse({
      customer: { name: form.get('name'), ...(email === '' ? {} : { email }) },
      lines: draftRequestLines(lines),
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
  const outOfStock = place.error instanceof ApiError && place.error.code === ErrorCode.OUT_OF_STOCK;

  return (
    <div className="space-y-6">
      <div>
        <Link className="text-sm text-slate-600 hover:underline" to=".." relative="path">
          ← Orders
        </Link>
        <h2 className="mt-1 text-xl font-semibold">New order</h2>
        <p className="text-sm text-slate-600">
          For phone and email orders. Placing it holds the stock for 7 days, until it is marked
          paid.
        </p>
      </div>

      <ProductPicker
        orgId={org.id}
        currency={org.currency}
        onAdd={(product, variant) => {
          setLines((current) => addToDraft(current, product, variant));
        }}
      />

      <form className="space-y-6" onSubmit={submit} noValidate aria-label="New order">
        <section className="space-y-3">
          <h3 className="font-semibold">Items</h3>
          {outOfStock ? (
            <Notice tone="warning">
              Some items no longer have enough stock. Nothing was reserved; change the quantities
              below and try again.
            </Notice>
          ) : (
            Object.keys(perLine).length === 0 && <ErrorNotice error={place.error} />
          )}
          {shown.lines !== undefined && <Notice tone="warning">{shown.lines}</Notice>}
          {lines.length === 0 ? (
            <p className="rounded-lg border border-dashed border-slate-300 bg-white px-6 py-6 text-center text-sm text-slate-600">
              No items yet. Find products above and add them.
            </p>
          ) : (
            <DraftLines
              lines={lines}
              currency={org.currency}
              errors={perLine}
              setLines={setLines}
            />
          )}
        </section>

        <section className="max-w-xl space-y-4">
          <h3 className="font-semibold">Customer</h3>
          <Field label="Name" name="name" autoComplete="off" error={shown['customer.name']} />
          <Field
            label="Email (optional)"
            name="email"
            type="email"
            autoComplete="off"
            error={shown['customer.email']}
            hint="Leave empty for a phone order without one."
          />
        </section>

        <Button type="submit" disabled={place.isPending || lines.length === 0}>
          {place.isPending ? 'Placing…' : 'Place order'}
        </Button>
      </form>
    </div>
  );
}

function DraftLines({
  lines,
  currency,
  errors,
  setLines,
}: {
  lines: DraftLine[];
  currency: Currency;
  errors: Record<string, string>;
  setLines: (update: (current: DraftLine[]) => DraftLine[]) => void;
}) {
  return (
    <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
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
                <td className="px-4 py-3">
                  <p>{line.label}</p>
                  <p className="font-mono text-xs text-slate-500">{line.sku}</p>
                </td>
                <td className="px-4 py-3 text-right tabular-nums">
                  {formatMoney(line.unitPriceMinor, currency)}
                </td>
                <td className="px-4 py-3">
                  <label htmlFor={id} className="sr-only">
                    Quantity of {line.sku}
                  </label>
                  <input
                    id={id}
                    type="number"
                    min={1}
                    step={1}
                    value={line.quantity}
                    aria-invalid={error !== undefined}
                    aria-describedby={error !== undefined ? `${id}-error` : undefined}
                    onChange={(event) => {
                      const quantity = Number(event.target.value);
                      setLines((current) => setDraftQuantity(current, line.variantId, quantity));
                    }}
                    className="w-20 rounded-md border border-slate-300 px-2 py-1 text-sm aria-invalid:border-rose-400"
                  />
                  {error !== undefined ? (
                    <p id={`${id}-error`} className="mt-1 text-xs text-rose-700">
                      {error}
                    </p>
                  ) : (
                    line.quantity > line.available && (
                      <p className="mt-1 text-xs text-amber-700">
                        Only {line.available} available when added
                      </p>
                    )
                  )}
                </td>
                <td className="px-4 py-3 text-right tabular-nums">
                  {formatMoney(line.unitPriceMinor * line.quantity, currency)}
                </td>
                <td className="px-4 py-3 text-right">
                  <button
                    type="button"
                    aria-label={`Remove ${line.sku}`}
                    className="rounded px-2 py-1 text-xs font-medium text-rose-700 ring-1 ring-rose-200 ring-inset hover:bg-rose-50"
                    onClick={() => {
                      setLines((current) => removeFromDraft(current, line.variantId));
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
              {formatMoney(draftTotal(lines), currency)}
            </td>
            <td />
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

/** Search the catalogue and add variants. Archived products and variants aren't offered. */
function ProductPicker({
  orgId,
  currency,
  onAdd,
}: {
  orgId: string;
  currency: Currency;
  onAdd: (product: Product, variant: Variant) => void;
}) {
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

  const results = useQuery({
    queryKey: [...productsQueryKey(orgId), 'picker', q],
    staleTime: 0,
    queryFn: () => {
      const params = new URLSearchParams({ limit: '10', sort: 'name' });
      if (q !== '') params.set('q', q);
      return api('GET', `/api/orgs/${orgId}/products?${params.toString()}`, {
        schema: productsResponseSchema,
      });
    },
  });

  const products = (results.data?.products ?? []).filter((p) => p.status !== 'archived');
  return (
    <Card>
      <section aria-label="Products to add" className="space-y-3">
        <div>
          <label htmlFor="picker-search" className="block text-sm font-medium text-slate-700">
            Find products
          </label>
          <input
            id="picker-search"
            type="search"
            value={typed}
            onChange={(event) => {
              setTyped(event.target.value);
            }}
            placeholder="Name or SKU"
            className="mt-1 block w-full max-w-md rounded-md border border-slate-300 px-3 py-2 text-sm"
          />
        </div>
        {results.isPending ? (
          <Loading />
        ) : results.isError ? (
          <ErrorNotice error={results.error} />
        ) : products.length === 0 ? (
          <p className="text-sm text-slate-600">No products found.</p>
        ) : (
          <ul className="divide-y divide-slate-200 text-sm">
            {products.flatMap((product) =>
              product.variants
                .filter((variant) => !variant.archived)
                .map((variant) => (
                  <li key={variant.id} className="flex items-center justify-between gap-4 py-2">
                    <div>
                      <p>
                        {variantLabel(product, variant)}
                        {product.status === 'draft' && (
                          <span className="ml-2 text-xs text-slate-500">(draft)</span>
                        )}
                      </p>
                      <p className="text-xs text-slate-500">
                        <span className="font-mono">{variant.sku}</span> ·{' '}
                        {formatMoney(variant.priceMinor, currency)} ·{' '}
                        {variant.available > 0
                          ? `${String(variant.available)} available`
                          : 'Sold out'}
                      </p>
                    </div>
                    <Button
                      tone="secondary"
                      aria-label={`Add ${variant.sku}`}
                      disabled={variant.available <= 0}
                      onClick={() => {
                        onAdd(product, variant);
                      }}
                    >
                      Add
                    </Button>
                  </li>
                )),
            )}
          </ul>
        )}
      </section>
    </Card>
  );
}

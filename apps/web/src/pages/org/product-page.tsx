// One product: its details, its variants with prices and stock, stock adjustments and the
// stock history of each variant. Buttons follow the roles (owner and admin edit the
// catalogue, every member adjusts stock), but only as a convenience: the API enforces them.
import {
  createVariantRequestSchema,
  ErrorCode,
  formatMoney,
  productSchema,
  stockAdjustmentRequestSchema,
  stockMovementsResponseSchema,
  updateProductRequestSchema,
  updateVariantRequestSchema,
  variantSchema,
  type Currency,
  type Product,
  type StockMovement,
  type Variant,
} from '@stockroom/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type SubmitEvent } from 'react';
import { Link, useParams } from 'react-router';
import { SelectField, StatusBadge, TextArea } from '../../components/catalogue-ui.tsx';
import { Button, Card, ErrorNotice, Field, Loading, Notice } from '../../components/ui.tsx';
import { api, ApiError } from '../../lib/api.ts';
import { errorMessage, fieldErrors } from '../../lib/api-error.ts';
import { canEditCatalogue, priceInputValue, readCount, readPrice } from '../../lib/catalogue.ts';
import { formatDate } from '../sessions-page.tsx';
import { productsQueryKey } from '../../lib/query-keys.ts';
import { useOrg } from './org-layout.tsx';
import { ProductImages } from './product-images.tsx';

export const productQueryKey = (orgId: string, productId: string) =>
  [...productsQueryKey(orgId), productId] as const;

const historyQueryKey = (orgId: string, variantId: string) =>
  ['org', orgId, 'stock-movements', variantId] as const;

/** Which panel under the variants table is open; one at a time. */
type Panel =
  { kind: 'none' } | { kind: 'add' } | { kind: 'edit' | 'stock' | 'history'; variantId: string };

export function ProductPage() {
  const { org, role } = useOrg();
  const { productId = '' } = useParams();
  const queryClient = useQueryClient();
  const [panel, setPanel] = useState<Panel>({ kind: 'none' });

  const product = useQuery({
    queryKey: productQueryKey(org.id, productId),
    queryFn: () =>
      api('GET', `/api/orgs/${org.id}/products/${encodeURIComponent(productId)}`, {
        schema: productSchema,
      }),
    staleTime: 0,
    retry: false,
  });

  /** After any change: this product, the list (prices, stock) and the history. */
  async function refresh() {
    await queryClient.invalidateQueries({ queryKey: productsQueryKey(org.id) });
    await queryClient.invalidateQueries({ queryKey: ['org', org.id, 'stock-movements'] });
  }

  if (product.isPending) return <Loading />;
  if (product.isError) {
    return product.error instanceof ApiError && product.error.status === 404 ? (
      <Notice tone="warning">
        This product doesn't exist in this shop.{' '}
        <Link className="font-medium underline" to=".." relative="path">
          Back to products
        </Link>
      </Notice>
    ) : (
      <ErrorNotice error={product.error} />
    );
  }

  const p = product.data;
  const editor = canEditCatalogue(role);
  const selected =
    panel.kind === 'edit' || panel.kind === 'stock' || panel.kind === 'history'
      ? p.variants.find((v) => v.id === panel.variantId)
      : undefined;
  const close = () => {
    setPanel({ kind: 'none' });
  };

  return (
    <div className="space-y-6">
      <div>
        <Link className="text-sm text-slate-600 hover:underline" to=".." relative="path">
          ← Products
        </Link>
        <div className="mt-1 flex items-center gap-3">
          <h2 className="text-xl font-semibold">{p.name}</h2>
          <StatusBadge status={p.status} />
        </div>
      </div>

      {editor ? (
        <ProductDetailsForm key={p.id} product={p} orgId={org.id} onSaved={refresh} />
      ) : (
        p.description !== '' && (
          <p className="max-w-2xl text-sm whitespace-pre-line text-slate-700">{p.description}</p>
        )
      )}

      <ProductImages
        product={p}
        orgId={org.id}
        editor={editor}
        onChanged={async (updated) => {
          queryClient.setQueryData(productQueryKey(org.id, p.id), updated);
          await refresh();
        }}
      />

      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="font-semibold">Variants</h3>
          {editor && (
            <Button
              tone="secondary"
              onClick={() => {
                setPanel({ kind: 'add' });
              }}
            >
              Add variant
            </Button>
          )}
        </div>
        <VariantsTable
          product={p}
          currency={org.currency}
          editor={editor}
          panel={panel}
          setPanel={setPanel}
          orgId={org.id}
          onChanged={refresh}
        />

        {panel.kind === 'add' && (
          <VariantForm
            title="New variant"
            orgId={org.id}
            productId={p.id}
            currency={org.currency}
            onDone={async () => {
              await refresh();
              close();
            }}
            onCancel={close}
          />
        )}
        {panel.kind === 'edit' && selected !== undefined && (
          <VariantForm
            title={`Edit ${selected.sku}`}
            orgId={org.id}
            productId={p.id}
            currency={org.currency}
            variant={selected}
            onDone={async () => {
              await refresh();
              close();
            }}
            onCancel={close}
          />
        )}
        {panel.kind === 'stock' && selected !== undefined && (
          <StockForm
            orgId={org.id}
            variant={selected}
            onDone={async () => {
              await refresh();
              setPanel({ kind: 'history', variantId: selected.id });
            }}
            onCancel={close}
          />
        )}
        {panel.kind === 'history' && selected !== undefined && (
          <StockHistory orgId={org.id} variant={selected} onClose={close} />
        )}
      </section>
    </div>
  );
}

function ProductDetailsForm({
  product,
  orgId,
  onSaved,
}: {
  product: Product;
  orgId: string;
  onSaved: () => Promise<void>;
}) {
  const [errors, setErrors] = useState<Record<string, string>>({});
  const save = useMutation({
    mutationFn: (changes: Record<string, string>) =>
      api('PATCH', `/api/orgs/${orgId}/products/${product.id}`, {
        body: changes,
        schema: productSchema,
      }),
    onSuccess: onSaved,
  });

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const parsed = updateProductRequestSchema.safeParse({
      name: form.get('name'),
      description: form.get('description'),
      status: form.get('status'),
    });
    if (!parsed.success) {
      setErrors(Object.fromEntries(parsed.error.issues.map((i) => [i.path.join('.'), i.message])));
      return;
    }
    setErrors({});
    // Only what changed, so the audit log shows real changes.
    const changes = Object.fromEntries(
      Object.entries(parsed.data).filter(
        ([field, value]) => value !== undefined && value !== product[field as keyof Product],
      ),
    ) as Record<string, string>;
    if (Object.keys(changes).length > 0) save.mutate(changes);
  }

  const shown = { ...fieldErrors(save.error), ...errors };
  return (
    <Card className="max-w-2xl">
      <form className="space-y-4" onSubmit={submit} noValidate aria-label="Product details">
        <ErrorNotice error={save.error} />
        {save.isSuccess && <Notice tone="success">Product saved.</Notice>}
        <Field label="Name" name="name" defaultValue={product.name} error={shown.name} />
        <TextArea
          label="Description"
          name="description"
          defaultValue={product.description}
          error={shown.description}
        />
        <SelectField label="Status" name="status" defaultValue={product.status}>
          <option value="draft">Draft (hidden from the shop)</option>
          <option value="active">Active (for sale)</option>
          <option value="archived">Archived (no longer sold)</option>
        </SelectField>
        <Button type="submit" disabled={save.isPending}>
          {save.isPending ? 'Saving…' : 'Save product'}
        </Button>
      </form>
    </Card>
  );
}

function VariantsTable({
  product,
  currency,
  editor,
  panel,
  setPanel,
  orgId,
  onChanged,
}: {
  product: Product;
  currency: Currency;
  editor: boolean;
  panel: Panel;
  setPanel: (panel: Panel) => void;
  orgId: string;
  onChanged: () => Promise<void>;
}) {
  const archive = useMutation({
    mutationFn: (variantId: string) =>
      api('DELETE', `/api/orgs/${orgId}/products/${product.id}/variants/${variantId}`, {
        schema: variantSchema,
      }),
    onSuccess: onChanged,
  });
  const isOpen = (kind: Panel['kind'], variantId: string) =>
    panel.kind === kind && 'variantId' in panel && panel.variantId === variantId;

  return (
    <div className="space-y-3">
      <ErrorNotice error={archive.error} />
      <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
        <table className="w-full text-sm">
          <thead className="bg-slate-50 text-left text-slate-600">
            <tr>
              <th className="px-4 py-3 font-medium">SKU</th>
              <th className="px-4 py-3 font-medium">Variant</th>
              <th className="px-4 py-3 text-right font-medium">Price</th>
              <th className="px-4 py-3 text-right font-medium">On hand</th>
              <th className="px-4 py-3 text-right font-medium">Reserved</th>
              <th className="px-4 py-3 text-right font-medium">Available</th>
              <th className="px-4 py-3" />
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200">
            {product.variants.map((v) => (
              <tr key={v.id} className={v.archived ? 'text-slate-400' : ''}>
                <td className="px-4 py-3 font-mono text-xs">{v.sku}</td>
                <td className="px-4 py-3">
                  {v.title === '' ? <span className="text-slate-400">—</span> : v.title}
                  {v.archived && <span className="ml-2 text-xs">(archived)</span>}
                </td>
                <td className="px-4 py-3 text-right tabular-nums">
                  {formatMoney(v.priceMinor, currency)}
                </td>
                <td className="px-4 py-3 text-right tabular-nums">{v.onHand}</td>
                <td className="px-4 py-3 text-right tabular-nums">{v.reserved}</td>
                <td className="px-4 py-3 text-right font-medium tabular-nums">{v.available}</td>
                <td className="px-4 py-3">
                  <div className="flex justify-end gap-2 whitespace-nowrap">
                    {!v.archived && (
                      <RowButton
                        label={`Adjust stock of ${v.sku}`}
                        pressed={isOpen('stock', v.id)}
                        onClick={() => {
                          setPanel({ kind: 'stock', variantId: v.id });
                        }}
                      >
                        Stock
                      </RowButton>
                    )}
                    <RowButton
                      label={`Stock history of ${v.sku}`}
                      pressed={isOpen('history', v.id)}
                      onClick={() => {
                        setPanel({ kind: 'history', variantId: v.id });
                      }}
                    >
                      History
                    </RowButton>
                    {editor && !v.archived && (
                      <>
                        <RowButton
                          label={`Edit ${v.sku}`}
                          pressed={isOpen('edit', v.id)}
                          onClick={() => {
                            setPanel({ kind: 'edit', variantId: v.id });
                          }}
                        >
                          Edit
                        </RowButton>
                        <RowButton
                          label={`Archive ${v.sku}`}
                          danger
                          disabled={archive.isPending}
                          onClick={() => {
                            if (window.confirm(`Archive ${v.sku}? It will no longer be sold.`)) {
                              archive.mutate(v.id);
                            }
                          }}
                        >
                          Archive
                        </RowButton>
                      </>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function RowButton({
  label,
  pressed,
  danger = false,
  disabled = false,
  onClick,
  children,
}: {
  label: string;
  pressed?: boolean;
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className={`rounded px-2 py-1 text-xs font-medium ring-1 ring-inset ${
        danger
          ? 'text-rose-700 ring-rose-200 hover:bg-rose-50'
          : pressed === true
            ? 'bg-indigo-50 text-indigo-700 ring-indigo-200'
            : 'text-slate-700 ring-slate-300 hover:bg-slate-50'
      }`}
    >
      {children}
    </button>
  );
}

/** Adds a variant, or edits one (SKU, name, price; stock only changes through adjustments). */
function VariantForm({
  title,
  orgId,
  productId,
  currency,
  variant,
  onDone,
  onCancel,
}: {
  title: string;
  orgId: string;
  productId: string;
  currency: Currency;
  variant?: Variant;
  onDone: () => Promise<void>;
  onCancel: () => void;
}) {
  const [errors, setErrors] = useState<Record<string, string>>({});
  const base = `/api/orgs/${orgId}/products/${productId}/variants`;
  const save = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      variant === undefined
        ? api('POST', base, { body, schema: variantSchema })
        : api('PATCH', `${base}/${variant.id}`, { body, schema: variantSchema }),
    onSuccess: onDone,
  });

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const price = readPrice(form.get('price'), currency);
    const values = {
      sku: form.get('sku'),
      title: form.get('title'),
      priceMinor: price.ok ? price.minor : 0,
      ...(variant === undefined ? { onHand: readCount(form.get('onHand')) } : {}),
    };
    const parsed =
      variant === undefined
        ? createVariantRequestSchema.safeParse(values)
        : updateVariantRequestSchema.safeParse(values);
    const found: Record<string, string> = {};
    if (!parsed.success) {
      for (const issue of parsed.error.issues) found[issue.path.join('.')] ??= issue.message;
    }
    if (!price.ok) found.priceMinor = price.error;
    if (!parsed.success || !price.ok) {
      setErrors(found);
      return;
    }
    setErrors({});
    const body: Record<string, unknown> = { ...parsed.data };
    if (variant !== undefined) {
      // Only what changed, so the audit log shows real changes.
      for (const field of ['sku', 'title', 'priceMinor'] as const) {
        if (body[field] === variant[field]) body[field] = undefined;
      }
      if (Object.values(body).every((value) => value === undefined)) {
        void onDone();
        return;
      }
    }
    save.mutate(body);
  }

  const skuTaken = save.error instanceof ApiError && save.error.code === ErrorCode.SKU_TAKEN;
  const shown: Record<string, string | undefined> = {
    ...fieldErrors(save.error),
    ...(skuTaken ? { sku: 'Another product or variant already uses this SKU' } : {}),
    ...errors,
  };
  return (
    <Card>
      <form className="space-y-4" onSubmit={submit} noValidate aria-label={title}>
        <h4 className="font-semibold">{title}</h4>
        {!skuTaken && <ErrorNotice error={save.error} />}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="SKU" name="sku" defaultValue={variant?.sku} error={shown.sku} />
          <Field
            label="Variant name"
            name="title"
            defaultValue={variant?.title}
            error={shown.title}
            hint='Like "Red / L".'
          />
          <Field
            label={`Price (${currency})`}
            name="price"
            inputMode="decimal"
            autoComplete="off"
            defaultValue={
              variant === undefined ? '' : priceInputValue(variant.priceMinor, currency)
            }
            error={shown.priceMinor}
          />
          {variant === undefined && (
            <Field
              label="Opening stock"
              name="onHand"
              type="number"
              min={0}
              step={1}
              defaultValue="0"
              error={shown.onHand}
            />
          )}
        </div>
        <div className="flex gap-2">
          <Button type="submit" disabled={save.isPending}>
            {save.isPending ? 'Saving…' : variant === undefined ? 'Add variant' : 'Save variant'}
          </Button>
          <Button tone="secondary" onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </form>
    </Card>
  );
}

/** Add or remove units with a reason; the API refuses to go below zero or below reserved. */
function StockForm({
  orgId,
  variant,
  onDone,
  onCancel,
}: {
  orgId: string;
  variant: Variant;
  onDone: () => Promise<void>;
  onCancel: () => void;
}) {
  const [errors, setErrors] = useState<Record<string, string>>({});
  const adjust = useMutation({
    mutationFn: (body: { delta: number; note: string }) =>
      api('POST', `/api/orgs/${orgId}/variants/${variant.id}/stock-adjustments`, {
        body,
        schema: variantSchema,
      }),
    onSuccess: onDone,
  });

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const quantity = Number(form.get('quantity'));
    const sign = form.get('direction') === 'remove' ? -1 : 1;
    const parsed = stockAdjustmentRequestSchema.safeParse({
      delta: Number.isInteger(quantity) && quantity > 0 ? sign * quantity : Number.NaN,
      note: form.get('note'),
    });
    if (!parsed.success) {
      const found: Record<string, string> = {};
      for (const issue of parsed.error.issues) found[issue.path.join('.')] ??= issue.message;
      if (found.delta !== undefined) found.delta = 'Enter a whole number of units, 1 or more';
      setErrors(found);
      return;
    }
    setErrors({});
    adjust.mutate(parsed.data);
  }

  const notEnough =
    adjust.error instanceof ApiError && adjust.error.code === ErrorCode.INSUFFICIENT_STOCK;
  const shown = { ...fieldErrors(adjust.error), ...errors };
  return (
    <Card>
      <form
        className="space-y-4"
        onSubmit={submit}
        noValidate
        aria-label={`Adjust stock of ${variant.sku}`}
      >
        <div>
          <h4 className="font-semibold">Adjust stock of {variant.sku}</h4>
          <p className="text-sm text-slate-600">
            {variant.onHand} on hand, {variant.reserved} reserved for pending orders.
          </p>
        </div>
        {notEnough ? (
          <Notice tone="warning">{errorMessage(adjust.error)}</Notice>
        ) : (
          <ErrorNotice error={adjust.error} />
        )}
        <div className="grid gap-4 sm:grid-cols-3">
          <SelectField label="Change" name="direction" defaultValue="add">
            <option value="add">Add units</option>
            <option value="remove">Remove units</option>
          </SelectField>
          <Field
            label="Quantity"
            name="quantity"
            type="number"
            min={1}
            step={1}
            error={shown.delta}
          />
          <Field
            label="Reason"
            name="note"
            maxLength={200}
            error={shown.note}
            hint='Like "New delivery" or "Damaged".'
          />
        </div>
        <div className="flex gap-2">
          <Button type="submit" disabled={adjust.isPending}>
            {adjust.isPending ? 'Saving…' : 'Save adjustment'}
          </Button>
          <Button tone="secondary" onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </form>
    </Card>
  );
}

const REASONS: Record<StockMovement['reason'], string> = {
  adjustment: 'Adjustment',
  order_placed: 'Order placed',
  order_paid: 'Order paid',
  order_cancelled: 'Order cancelled',
  order_expired: 'Order expired',
  order_refunded: 'Order refunded',
  import: 'Import',
};

function StockHistory({
  orgId,
  variant,
  onClose,
}: {
  orgId: string;
  variant: Variant;
  onClose: () => void;
}) {
  const history = useInfiniteQuery({
    queryKey: historyQueryKey(orgId, variant.id),
    staleTime: 0,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ variantId: variant.id, limit: '20' });
      if (pageParam !== undefined) params.set('before', pageParam);
      return api('GET', `/api/orgs/${orgId}/stock-movements?${params.toString()}`, {
        schema: stockMovementsResponseSchema,
      });
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });

  return (
    <Card>
      <section aria-label={`Stock history of ${variant.sku}`} className="space-y-3">
        <div className="flex items-baseline justify-between">
          <h4 className="font-semibold">Stock history of {variant.sku}</h4>
          <button
            type="button"
            className="text-sm text-slate-600 hover:underline"
            onClick={onClose}
          >
            Close
          </button>
        </div>
        {history.isPending ? (
          <Loading />
        ) : history.isError ? (
          <ErrorNotice error={history.error} />
        ) : (
          <ul className="divide-y divide-slate-200 text-sm">
            {history.data.pages
              .flatMap((page) => page.movements)
              .map((m) => (
                <li key={m.id} className="flex items-start justify-between gap-4 py-2">
                  <div>
                    <p>
                      <span
                        className={`font-medium tabular-nums ${m.onHandDelta < 0 ? 'text-rose-700' : 'text-emerald-700'}`}
                      >
                        {signed(m.onHandDelta)}
                      </span>{' '}
                      {REASONS[m.reason]}
                      {m.note !== '' && <span className="text-slate-600">: {m.note}</span>}
                      {m.reservedDelta !== 0 && (
                        <span className="text-slate-500">
                          {' '}
                          (reserved {signed(m.reservedDelta)})
                        </span>
                      )}
                    </p>
                    <p className="text-xs text-slate-500">{m.actor?.name ?? 'System'}</p>
                  </div>
                  <time className="shrink-0 text-xs text-slate-500" dateTime={m.at}>
                    {formatDate(m.at)}
                  </time>
                </li>
              ))}
          </ul>
        )}
        {history.hasNextPage && (
          <Button
            tone="secondary"
            disabled={history.isFetchingNextPage}
            onClick={() => {
              void history.fetchNextPage();
            }}
          >
            {history.isFetchingNextPage ? 'Loading…' : 'Show older'}
          </Button>
        )}
      </section>
    </Card>
  );
}

function signed(n: number): string {
  return n > 0 ? `+${String(n)}` : String(n);
}

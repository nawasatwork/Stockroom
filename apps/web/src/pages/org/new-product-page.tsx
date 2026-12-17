// A new product with its first variant (every product has at least one). Owner and admin.
// The price is typed as text and converted exactly with the shared money helpers (ADR 0015).
import {
  createProductRequestSchema,
  ErrorCode,
  productSchema,
  type CreateProductRequest,
} from '@stockroom/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type SubmitEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { SelectField, TextArea } from '../../components/catalogue-ui.tsx';
import { Button, Card, ErrorNotice, Field, Notice } from '../../components/ui.tsx';
import { api, ApiError } from '../../lib/api.ts';
import { fieldErrors } from '../../lib/api-error.ts';
import {
  canEditCatalogue,
  flattenVariantErrors,
  readCount,
  readPrice,
} from '../../lib/catalogue.ts';
import { productsQueryKey } from '../../lib/query-keys.ts';
import { useOrg } from './org-layout.tsx';
import { productQueryKey } from './product-page.tsx';

export function NewProductPage() {
  const { org, role } = useOrg();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [errors, setErrors] = useState<Record<string, string>>({});
  const create = useMutation({
    mutationFn: (body: CreateProductRequest) =>
      api('POST', `/api/orgs/${org.id}/products`, { body, schema: productSchema }),
    onSuccess: async (product) => {
      queryClient.setQueryData(productQueryKey(org.id, product.id), product);
      await queryClient.invalidateQueries({ queryKey: productsQueryKey(org.id), exact: false });
      void navigate(`../${product.id}`, { relative: 'path' });
    },
  });

  if (!canEditCatalogue(role)) {
    return <Notice>Only an owner or admin can add products.</Notice>;
  }

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const price = readPrice(form.get('price'), org.currency);
    const parsed = createProductRequestSchema.safeParse({
      name: form.get('name'),
      description: form.get('description'),
      status: form.get('status'),
      variant: {
        sku: form.get('sku'),
        title: form.get('title'),
        priceMinor: price.ok ? price.minor : 0,
        onHand: readCount(form.get('onHand')),
      },
    });
    const found: Record<string, string> = {};
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        found[issue.path.join('.')] ??= issue.message;
      }
    }
    if (!price.ok) found.priceMinor = price.error;
    if (!parsed.success || !price.ok) {
      setErrors(flattenVariantErrors(found));
      return;
    }
    setErrors({});
    create.mutate(parsed.data);
  }

  const skuTaken = create.error instanceof ApiError && create.error.code === ErrorCode.SKU_TAKEN;
  const shown: Record<string, string | undefined> = {
    ...flattenVariantErrors(fieldErrors(create.error)),
    ...(skuTaken ? { sku: 'Another product or variant already uses this SKU' } : {}),
    ...errors,
  };

  return (
    <Card className="max-w-2xl">
      <form className="space-y-5" onSubmit={submit} noValidate>
        <div className="flex items-baseline justify-between">
          <h2 className="text-lg font-semibold">New product</h2>
          <Link className="text-sm text-slate-600 hover:underline" to=".." relative="path">
            Back to products
          </Link>
        </div>
        {!skuTaken && <ErrorNotice error={create.error} />}
        <Field label="Name" name="name" error={shown.name} required maxLength={200} />
        <TextArea
          label="Description"
          name="description"
          error={shown.description}
          hint="Optional. Shown on the shop page."
        />
        <SelectField label="Status" name="status" defaultValue="draft">
          <option value="draft">Draft (hidden from the shop)</option>
          <option value="active">Active (for sale)</option>
        </SelectField>

        <fieldset className="space-y-4 rounded-control border border-slate-200 p-4">
          <legend className="px-1 text-sm font-medium text-slate-700">First variant</legend>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              label="SKU"
              name="sku"
              error={shown.sku}
              hint="Your stock code, unique in the shop."
              required
              maxLength={64}
            />
            <Field
              label="Variant name"
              name="title"
              error={shown.title}
              hint='Optional, like "Red / L".'
              maxLength={100}
            />
            <Field
              label={`Price (${org.currency})`}
              name="price"
              inputMode="decimal"
              autoComplete="off"
              error={shown.priceMinor}
              required
            />
            <Field
              label="Opening stock"
              name="onHand"
              type="number"
              min={0}
              step={1}
              defaultValue="0"
              error={shown.onHand}
              hint="Units in the shop now. Recorded in the stock history."
            />
          </div>
        </fieldset>

        <Button type="submit" disabled={create.isPending}>
          {create.isPending ? 'Creating…' : 'Create product'}
        </Button>
      </form>
    </Card>
  );
}

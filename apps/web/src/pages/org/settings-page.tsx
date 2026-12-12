// Shop settings (owner only): name, currency and whether the public shop page is open.
import {
  orgResponseSchema,
  updateOrgRequestSchema,
  type UpdateOrgRequest,
} from '@stockroom/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type SubmitEvent } from 'react';
import { CurrencySelect } from '../../components/currency-select.tsx';
import { Button, Card, ErrorNotice, Field, Notice } from '../../components/ui.tsx';
import { api } from '../../lib/api.ts';
import { fieldErrors } from '../../lib/api-error.ts';
import { ME_QUERY_KEY } from '../../lib/auth.ts';
import { orgQueryKey, useOrg } from './org-layout.tsx';

export function SettingsPage() {
  const { org, role } = useOrg();
  const queryClient = useQueryClient();
  const [errors, setErrors] = useState<Record<string, string>>({});
  const save = useMutation({
    mutationFn: (changes: UpdateOrgRequest) =>
      api('PATCH', `/api/orgs/${org.id}`, { body: changes, schema: orgResponseSchema }),
    onSuccess: async (updated) => {
      queryClient.setQueryData(orgQueryKey(org.id), updated);
      // The name also appears in the organisations list.
      await queryClient.invalidateQueries({ queryKey: ME_QUERY_KEY });
    },
  });

  if (role !== 'owner') {
    return <Notice>Only the owner can change the shop's settings.</Notice>;
  }

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    // A checkbox sends "on" when ticked and nothing otherwise, so it's read by hand.
    const parsed = updateOrgRequestSchema.safeParse({
      name: form.get('name'),
      currency: form.get('currency'),
      shopOpen: form.get('shopOpen') === 'on',
    });
    if (!parsed.success) {
      setErrors(Object.fromEntries(parsed.error.issues.map((i) => [i.path.join('.'), i.message])));
      return;
    }
    setErrors({});
    save.mutate(parsed.data);
  }

  const shown = { ...fieldErrors(save.error), ...errors };
  return (
    <Card className="max-w-xl">
      <form className="space-y-5" onSubmit={submit} noValidate>
        <ErrorNotice error={save.error} />
        {save.isSuccess && <Notice tone="success">Settings saved.</Notice>}
        <Field label="Shop name" name="name" defaultValue={org.name} error={shown.name} />
        <CurrencySelect
          defaultValue={org.currency}
          hint="Every price in the shop uses this currency. It can't change once the shop has products."
        />
        <div className="flex items-start gap-3">
          <input
            id="field-shopOpen"
            name="shopOpen"
            type="checkbox"
            defaultChecked={org.shopOpen}
            className="mt-1 h-4 w-4 rounded border-slate-300"
          />
          <div>
            <label htmlFor="field-shopOpen" className="text-sm font-medium text-slate-700">
              Shop is open
            </label>
            <p className="text-xs text-slate-500">
              When open, anyone can see active products and place orders on the shop&apos;s public
              page. Draft and archived products stay hidden.
            </p>
            <p className="mt-1 text-xs text-slate-500">
              Public page:{' '}
              <a
                className="font-mono text-indigo-600 hover:underline"
                href={`/shop/${org.slug}`}
                target="_blank"
                rel="noreferrer"
              >
                {`${window.location.origin}/shop/${org.slug}`}
              </a>
              {!org.shopOpen && ' (shows "not open" until you open the shop)'}
            </p>
          </div>
        </div>
        <Button type="submit" disabled={save.isPending}>
          {save.isPending ? 'Saving…' : 'Save settings'}
        </Button>
      </form>
    </Card>
  );
}

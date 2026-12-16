// The shop's API keys (owners and admins): how its own programs sign in (ADR 0027).
import {
  API_KEY_EXPIRY_DAYS,
  API_REQUESTS_PER_DAY,
  API_REQUESTS_PER_MINUTE,
  API_SCOPES,
  apiKeysResponseSchema,
  apiKeyWithSecretSchema,
  createApiKeyRequestSchema,
  DEFAULT_API_KEY_EXPIRY_DAYS,
  MAX_API_KEYS,
  type ApiKey,
  type CreateApiKeyRequest,
} from '@stockroom/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type SubmitEvent } from 'react';
import { SecretNotice } from '../../components/secret-notice.tsx';
import { Button, Card, ErrorNotice, Field, Loading } from '../../components/ui.tsx';
import { Pill } from '../../components/webhook-ui.tsx';
import { fieldErrors } from '../../lib/api-error.ts';
import { curlExample, expiryLabel, keyStatus, SCOPE_LABELS } from '../../lib/api-keys.ts';
import { api } from '../../lib/api.ts';
import { formatDate } from '../sessions-page.tsx';
import { useOrg } from './org-layout.tsx';

const API_GUIDE_URL = 'https://github.com/nawasatwork/Stockroom/blob/main/docs/API.md';

export function ApiKeysPage() {
  const { org } = useOrg();
  const queryClient = useQueryClient();
  const path = `/api/orgs/${org.id}/api-keys`;
  const queryKey = ['org', org.id, 'api-keys'] as const;
  const refresh = () => queryClient.invalidateQueries({ queryKey });
  const keys = useQuery({
    queryKey,
    queryFn: () => api('GET', path, { schema: apiKeysResponseSchema }),
    // "Last used" changes without us.
    staleTime: 0,
  });
  const create = useMutation({
    mutationFn: (input: CreateApiKeyRequest) =>
      api('POST', path, { body: input, schema: apiKeyWithSecretSchema }),
    onSuccess: refresh,
  });
  const revoke = useMutation({
    mutationFn: (key: ApiKey) => api('DELETE', `${path}/${key.id}`),
    onSuccess: async (_, key) => {
      // Don't go on showing a key that no longer works.
      if (create.data?.apiKey.id === key.id) create.reset();
      await refresh();
    },
  });

  if (keys.isPending) return <Loading />;
  if (keys.isError) return <ErrorNotice error={keys.error} />;
  const list = keys.data.keys;

  return (
    <div className="space-y-6">
      <p className="max-w-2xl text-sm text-slate-600">
        With a key, another program can read your shop's data: a stock display, a report, a packing
        tool. All keys together can make {API_REQUESTS_PER_MINUTE} requests a minute and{' '}
        {API_REQUESTS_PER_DAY.toLocaleString('en')} a day.{' '}
        <a
          className="text-indigo-700 hover:underline"
          href={API_GUIDE_URL}
          target="_blank"
          rel="noreferrer"
        >
          How to use the API
        </a>
      </p>

      {create.data !== undefined && (
        <SecretNotice
          key={create.data.apiKey.id}
          title={`Copy the key "${create.data.apiKey.name}" now. It is shown only once.`}
          secret={create.data.secret}
        >
          <p>Treat it like a password. A first request to try:</p>
          <pre className="mt-1 overflow-x-auto rounded border border-emerald-200 bg-white px-2 py-1 text-xs">
            {curlExample(create.data.secret, window.location.origin)}
          </pre>
        </SecretNotice>
      )}

      <ErrorNotice error={revoke.error} />
      {list.length > 0 && (
        <ul className="divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white">
          {list.map((key) => (
            <KeyRow
              key={key.id}
              apiKey={key}
              busy={revoke.isPending}
              onRevoke={() => {
                if (
                  window.confirm(`Revoke "${key.name}"? Programs that use it stop working at once.`)
                ) {
                  revoke.mutate(key);
                }
              }}
            />
          ))}
        </ul>
      )}

      {list.length >= MAX_API_KEYS ? (
        <p className="text-sm text-slate-500">
          A shop can have {MAX_API_KEYS} keys. Revoke one to make another.
        </p>
      ) : (
        <Card className="max-w-2xl">
          <h2 className="mb-4 font-semibold">New key</h2>
          <KeyForm
            // Empty again after each new key.
            key={create.data?.apiKey.id}
            pending={create.isPending}
            error={create.error}
            onSubmit={(input) => {
              create.mutate(input);
            }}
          />
        </Card>
      )}
    </div>
  );
}

function KeyRow({
  apiKey,
  busy,
  onRevoke,
}: {
  apiKey: ApiKey;
  busy: boolean;
  onRevoke: () => void;
}) {
  const status = keyStatus(apiKey);
  return (
    <li className="flex items-center justify-between gap-4 px-6 py-4">
      <div className="min-w-0">
        <p className="flex flex-wrap items-center gap-2">
          <span className="font-medium break-words">{apiKey.name}</span>
          <code className="text-xs text-slate-500">{apiKey.prefix}…</code>
          {status === 'expired' && <Pill tone="bad">Expired</Pill>}
          {status === 'soon' && <Pill tone="busy">Expires soon</Pill>}
        </p>
        <p className="text-sm text-slate-500">
          {apiKey.scopes.map((scope) => SCOPE_LABELS[scope].label).join(', ')} ·{' '}
          {apiKey.expiresAt === null
            ? 'never expires'
            : `${status === 'expired' ? 'expired' : 'expires'} ${formatDate(apiKey.expiresAt)}`}
        </p>
        <p className="text-sm text-slate-500">
          Made by {apiKey.createdBy ?? 'a former user'} ·{' '}
          {apiKey.lastUsedAt === null
            ? 'never used'
            : `last used about ${formatDate(apiKey.lastUsedAt)}`}
        </p>
      </div>
      <Button
        tone="secondary"
        disabled={busy}
        aria-label={`Revoke ${apiKey.name}`}
        onClick={onRevoke}
      >
        Revoke
      </Button>
    </li>
  );
}

function KeyForm({
  pending,
  error,
  onSubmit,
}: {
  pending: boolean;
  error: unknown;
  onSubmit: (input: CreateApiKeyRequest) => void;
}) {
  const [errors, setErrors] = useState<Record<string, string>>({});

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const days = form.get('expiresInDays');
    const parsed = createApiKeyRequestSchema.safeParse({
      name: form.get('name'),
      scopes: form.getAll('scopes'),
      expiresInDays: days === '' ? null : Number(days),
    });
    if (!parsed.success) {
      setErrors(
        Object.fromEntries(parsed.error.issues.map((i) => [String(i.path[0] ?? ''), i.message])),
      );
      return;
    }
    setErrors({});
    onSubmit(parsed.data);
  }

  const shown = { ...fieldErrors(error), ...errors };
  return (
    <form className="space-y-4" onSubmit={submit} noValidate>
      {shown.name === undefined && <ErrorNotice error={error} />}
      <Field
        label="Name"
        name="name"
        maxLength={60}
        placeholder="Warehouse"
        error={shown.name}
        hint="What will use it, so you know later which key is which."
      />
      <fieldset>
        <legend className="text-sm font-medium text-slate-700">It may</legend>
        <div className="mt-2 space-y-2">
          {API_SCOPES.map((scope) => (
            <label key={scope} className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                name="scopes"
                value={scope}
                className="mt-0.5 h-4 w-4 rounded border-slate-300"
              />
              <span>
                {SCOPE_LABELS[scope].label}{' '}
                <span className="text-slate-500">({SCOPE_LABELS[scope].hint})</span>
              </span>
            </label>
          ))}
        </div>
        {shown.scopes !== undefined && <p className="mt-1 text-xs text-rose-700">{shown.scopes}</p>}
      </fieldset>
      <div>
        <label htmlFor="field-expires" className="block text-sm font-medium text-slate-700">
          Expires
        </label>
        <select
          id="field-expires"
          name="expiresInDays"
          defaultValue={DEFAULT_API_KEY_EXPIRY_DAYS}
          className="mt-1 block w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm"
        >
          {API_KEY_EXPIRY_DAYS.map((days) => (
            <option key={days} value={days ?? ''}>
              {expiryLabel(days)}
            </option>
          ))}
        </select>
      </div>
      <Button type="submit" disabled={pending}>
        {pending ? 'Making…' : 'Make key'}
      </Button>
    </form>
  );
}

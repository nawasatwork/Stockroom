// Pieces shared by the two webhook pages.
import {
  createWebhookRequestSchema,
  ORDER_EVENT_TYPES,
  type CreateWebhookRequest,
  type WebhookEndpoint,
} from '@stockroom/shared';
import { useState, type SubmitEvent } from 'react';
import { fieldErrors } from '../lib/api-error.ts';
import { EVENT_LABELS } from '../lib/webhooks.ts';
import { Button, ErrorNotice, Field, Notice } from './ui.tsx';

const TONES = {
  good: 'bg-emerald-100 text-emerald-800',
  busy: 'bg-amber-100 text-amber-800',
  bad: 'bg-rose-100 text-rose-800',
  off: 'bg-slate-200 text-slate-700',
} as const;

export function Pill({ tone, children }: { tone: keyof typeof TONES; children: string }) {
  return (
    <span className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${TONES[tone]}`}>
      {children}
    </span>
  );
}

/** The signing secret, right after it was made. It can't be shown again. */
export function SecretNotice({ secret }: { secret: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Notice tone="success">
      <p className="font-medium">Copy the signing secret now. It is shown only once.</p>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        <code className="rounded border border-emerald-200 bg-white px-2 py-1 text-xs break-all">
          {secret}
        </code>
        <Button
          tone="secondary"
          onClick={() => {
            void navigator.clipboard.writeText(secret).then(() => {
              setCopied(true);
            });
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      <p className="mt-2">
        Your receiver needs it to check that a message really comes from Stockroom.
      </p>
    </Notice>
  );
}

/** Address and events: for a new endpoint, and for changing one. */
export function EndpointForm({
  endpoint,
  submitLabel,
  pending,
  error,
  onSubmit,
}: {
  endpoint?: WebhookEndpoint;
  submitLabel: string;
  pending: boolean;
  error: unknown;
  onSubmit: (input: CreateWebhookRequest) => void;
}) {
  const [errors, setErrors] = useState<Record<string, string>>({});

  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const parsed = createWebhookRequestSchema.safeParse({
      url: form.get('url'),
      events: form.getAll('events'),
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
      {shown.url === undefined && <ErrorNotice error={error} />}
      <Field
        label="Address"
        name="url"
        type="url"
        placeholder="https://example.com/stockroom"
        defaultValue={endpoint?.url}
        error={shown.url}
        hint="Where we send the events. It must start with https://."
      />
      <fieldset>
        <legend className="text-sm font-medium text-slate-700">Events</legend>
        <div className="mt-2 grid gap-2 sm:grid-cols-2">
          {ORDER_EVENT_TYPES.map((type) => (
            <label key={type} className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                name="events"
                value={type}
                defaultChecked={endpoint === undefined || endpoint.events.includes(type)}
                className="h-4 w-4 rounded border-slate-300"
              />
              {EVENT_LABELS[type]}
              <code className="text-xs text-slate-500">{type}</code>
            </label>
          ))}
        </div>
        {shown.events !== undefined && <p className="mt-1 text-xs text-rose-700">{shown.events}</p>}
      </fieldset>
      <Button type="submit" disabled={pending}>
        {pending ? 'Saving…' : submitLabel}
      </Button>
    </form>
  );
}

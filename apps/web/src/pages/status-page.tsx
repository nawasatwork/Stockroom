// M0's only page: proves the whole chain works (browser → dev proxy / Vercel rewrite →
// API → MongoDB and Redis) by showing the API's readiness.
import { readyResponseSchema } from '@stockroom/shared';
import { useQuery } from '@tanstack/react-query';
import { ApiError, apiGet } from '../lib/api.ts';

export function StatusPage() {
  const ready = useQuery({
    queryKey: ['api', 'ready'],
    queryFn: () => apiGet('/api/ready', readyResponseSchema),
    refetchInterval: 15_000,
  });

  return (
    <section>
      <h1 className="text-2xl font-semibold tracking-tight">System status</h1>
      <p className="mt-1 text-slate-600">
        Commerce operations for small shops. This page checks that every part of the system is
        reachable.
      </p>

      <div className="mt-8 rounded-panel border border-slate-200 bg-white shadow-panel p-6">
        {ready.isPending && (
          // The free API host sleeps when idle; the first request can take about a minute.
          <StatusLine tone="neutral" label="Checking the API… (it may be waking up)" />
        )}

        {ready.isSuccess && (
          <>
            <StatusLine tone="good" label="API is ready" />
            <ul className="mt-4 space-y-2">
              {Object.entries(ready.data.checks).map(([name, state]) => (
                <li key={name} className="flex justify-between text-sm">
                  <span className="font-mono">{name}</span>
                  <span className="text-emerald-700">{state}</span>
                </li>
              ))}
            </ul>
            {ready.data.features && (
              // Optional features: when one is off or misconfigured the API still serves
              // everything else, so this is information, not an outage.
              <>
                <h2 className="mt-6 text-sm font-medium text-slate-700">Optional features</h2>
                <ul className="mt-2 space-y-2">
                  {Object.entries(ready.data.features).map(([name, state]) => (
                    <li key={name} className="flex justify-between text-sm">
                      <span className="font-mono">{name}</span>
                      <span className={FEATURE_CLASSES[state]}>{state}</span>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </>
        )}

        {ready.isError && (
          <>
            <StatusLine tone="bad" label={errorLabel(ready.error)} />
            {ready.error instanceof ApiError && ready.error.problem && (
              <p className="mt-3 text-xs text-slate-600">
                Request ID: <span className="font-mono">{ready.error.problem.requestId}</span>
              </p>
            )}
          </>
        )}
      </div>
    </section>
  );
}

function errorLabel(error: Error): string {
  if (error instanceof ApiError && error.problem) return error.problem.detail ?? error.message;
  return 'The API is not reachable.';
}

const FEATURE_CLASSES = {
  on: 'text-emerald-700',
  off: 'text-slate-600',
  misconfigured: 'text-amber-700',
} as const;

const TONE_CLASSES = {
  good: 'bg-emerald-500',
  bad: 'bg-rose-500',
  neutral: 'bg-slate-400 animate-pulse',
} as const;

function StatusLine({ tone, label }: { tone: keyof typeof TONE_CLASSES; label: string }) {
  return (
    <p className="flex items-center gap-3 font-medium">
      <span className={`h-2.5 w-2.5 rounded-full ${TONE_CLASSES[tone]}`} aria-hidden="true" />
      {label}
    </p>
  );
}

import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { RouterProvider } from 'react-router';
import './index.css';
import { onSignedOut } from './lib/api.ts';
import { switchUser } from './lib/auth.ts';
import { createErrorReporter, routePattern } from './lib/error-reports.ts';
import { router } from './router.tsx';

// Errors go to Sentry if the build was given its address (ADR 0031). They come from three
// places: code outside React, rendering, and answers that don't fit their schema, which
// TanStack Query catches for us.
const report = createErrorReporter({
  dsn: import.meta.env.VITE_SENTRY_DSN,
  release: import.meta.env.VITE_VERCEL_GIT_COMMIT_SHA,
  route: () => routePattern(router.state.matches),
});
window.addEventListener('error', (event) => {
  report(event.error);
});
window.addEventListener('unhandledrejection', (event) => {
  report(event.reason);
});
function onRenderError(error: unknown) {
  console.error(error);
  report(error);
}

// One cache for all server data. Defaults: data counts as fresh for 30 s, and a failed
// request is retried once (more retries would only delay showing an error).
const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: report }),
  mutationCache: new MutationCache({ onError: report }),
  defaultOptions: { queries: { staleTime: 30_000, retry: 1 } },
});

// The session ended (signed out elsewhere, revoked, expired): forget what this user could
// see. Pages behind <RequireAuth> then send them to sign in; public pages stay put.
onSignedOut(() => {
  switchUser(queryClient, null);
});

const rootElement = document.getElementById('root');
if (!rootElement) throw new Error('Missing #root element in index.html');

createRoot(rootElement, {
  onCaughtError: onRenderError,
  onUncaughtError: onRenderError,
}).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);

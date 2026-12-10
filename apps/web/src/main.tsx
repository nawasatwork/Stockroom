import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { RouterProvider } from 'react-router';
import './index.css';
import { onSignedOut } from './lib/api.ts';
import { ME_QUERY_KEY } from './lib/auth.ts';
import { router } from './router.tsx';

// One cache for all server data. Defaults: data counts as fresh for 30 s, and a failed
// request is retried once (more retries would only delay showing an error).
const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 30_000, retry: 1 } },
});

// The session ended (signed out elsewhere, revoked, expired): forget what this user could
// see. Pages behind <RequireAuth> then send them to sign in; public pages stay put.
onSignedOut(() => {
  queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== ME_QUERY_KEY[0] });
  queryClient.setQueryData(ME_QUERY_KEY, null);
});

const rootElement = document.getElementById('root');
if (!rootElement) throw new Error('Missing #root element in index.html');

createRoot(rootElement).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);

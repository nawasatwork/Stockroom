import { createBrowserRouter } from 'react-router';
import { AppLayout } from './components/app-layout.tsx';
import { RouteError } from './components/route-error.tsx';
import { NotFoundPage } from './pages/not-found-page.tsx';
import { StatusPage } from './pages/status-page.tsx';

export const router = createBrowserRouter([
  {
    path: '/',
    element: <AppLayout />,
    // Shown instead of the page if rendering throws, so one bug can't blank the whole app.
    errorElement: <RouteError />,
    children: [
      { index: true, element: <StatusPage /> },
      { path: '*', element: <NotFoundPage /> },
    ],
  },
]);

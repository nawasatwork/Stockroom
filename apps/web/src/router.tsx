import { createBrowserRouter, Navigate, type RouteObject } from 'react-router';
import { AppLayout } from './components/app-layout.tsx';
import { RequireAuth } from './components/require-auth.tsx';
import { RouteError } from './components/route-error.tsx';
import { Loading } from './components/ui.tsx';
import { HomePage } from './pages/home-page.tsx';
import { NotFoundPage } from './pages/not-found-page.tsx';

// Every page except the shell and the home page is loaded when first opened ("lazy"), so
// a visitor to one shop's page doesn't download the whole dashboard, and the first load
// stays small. Vite puts each page in its own chunk; code they share goes in shared chunks.
//
// `page` turns "a module and the name of its component" into React Router's lazy route.
function page<M>(load: () => Promise<M>, name: keyof M): Pick<RouteObject, 'lazy'> {
  return {
    lazy: async () => ({ Component: (await load())[name] as React.ComponentType }),
  };
}

// While the first lazily loaded page of a visit arrives.
const loading = <Loading />;

// Paths used in emails (verify-email, reset-password, accept-invite, sign-in,
// forgot-password) are a contract with the API's email templates: don't rename them.
export const router = createBrowserRouter([
  {
    path: '/',
    element: <AppLayout />,
    // Shown instead of the page if rendering throws, so one bug can't blank the whole app.
    errorElement: <RouteError />,
    hydrateFallbackElement: loading,
    children: [
      { index: true, element: <HomePage /> },
      { path: 'status', ...page(() => import('./pages/status-page.tsx'), 'StatusPage') },
      {
        path: 'developers',
        ...page(() => import('./pages/developers-page.tsx'), 'DevelopersPage'),
      },
      { path: 'sign-in', ...page(() => import('./pages/auth/sign-in-page.tsx'), 'SignInPage') },
      { path: 'sign-up', ...page(() => import('./pages/auth/sign-up-page.tsx'), 'SignUpPage') },
      {
        path: 'verify-email',
        ...page(() => import('./pages/auth/verify-email-page.tsx'), 'VerifyEmailPage'),
      },
      {
        path: 'forgot-password',
        ...page(() => import('./pages/auth/password-pages.tsx'), 'ForgotPasswordPage'),
      },
      {
        path: 'reset-password',
        ...page(() => import('./pages/auth/password-pages.tsx'), 'ResetPasswordPage'),
      },
      {
        path: 'accept-invite',
        ...page(() => import('./pages/accept-invite-page.tsx'), 'AcceptInvitePage'),
      },
      {
        element: <RequireAuth />,
        children: [
          {
            path: 'account/sessions',
            ...page(() => import('./pages/sessions-page.tsx'), 'SessionsPage'),
          },
          {
            path: 'orgs/:orgId',
            ...page(() => import('./pages/org/org-layout.tsx'), 'OrgLayout'),
            children: [
              // A shop opens on its products, the work of every role.
              { index: true, element: <Navigate to="products" replace /> },
              {
                path: 'products',
                ...page(() => import('./pages/org/products-page.tsx'), 'ProductsPage'),
              },
              {
                path: 'products/new',
                ...page(() => import('./pages/org/new-product-page.tsx'), 'NewProductPage'),
              },
              {
                path: 'products/import',
                ...page(() => import('./pages/org/imports-page.tsx'), 'ImportsPage'),
              },
              {
                path: 'products/import/:importId',
                ...page(() => import('./pages/org/import-page.tsx'), 'ImportPage'),
              },
              {
                path: 'products/:productId',
                ...page(() => import('./pages/org/product-page.tsx'), 'ProductPage'),
              },
              {
                path: 'orders',
                ...page(() => import('./pages/org/orders-page.tsx'), 'OrdersPage'),
              },
              {
                path: 'orders/new',
                ...page(() => import('./pages/org/new-order-page.tsx'), 'NewOrderPage'),
              },
              {
                path: 'orders/:orderId',
                ...page(() => import('./pages/org/order-page.tsx'), 'OrderPage'),
              },
              {
                path: 'members',
                ...page(() => import('./pages/org/members-page.tsx'), 'MembersPage'),
              },
              {
                path: 'invites',
                ...page(() => import('./pages/org/invites-page.tsx'), 'InvitesPage'),
              },
              { path: 'audit', ...page(() => import('./pages/org/audit-page.tsx'), 'AuditPage') },
              {
                path: 'webhooks',
                ...page(() => import('./pages/org/webhooks-page.tsx'), 'WebhooksPage'),
              },
              {
                path: 'webhooks/:webhookId',
                ...page(() => import('./pages/org/webhook-page.tsx'), 'WebhookPage'),
              },
              {
                path: 'api-keys',
                ...page(() => import('./pages/org/api-keys-page.tsx'), 'ApiKeysPage'),
              },
              {
                path: 'settings',
                ...page(() => import('./pages/org/settings-page.tsx'), 'SettingsPage'),
              },
            ],
          },
        ],
      },
      { path: '*', element: <NotFoundPage /> },
    ],
  },
  {
    // The public shop: its own frame, no sign-in (M2 design note, "Public shop").
    path: '/shop/:slug',
    ...page(() => import('./pages/shop/shop-layout.tsx'), 'ShopLayout'),
    errorElement: <RouteError />,
    hydrateFallbackElement: loading,
    children: [
      { index: true, ...page(() => import('./pages/shop/shop-page.tsx'), 'ShopPage') },
      { path: 'cart', ...page(() => import('./pages/shop/cart-page.tsx'), 'CartPage') },
      {
        path: 'order',
        ...page(() => import('./pages/shop/customer-order-page.tsx'), 'CustomerOrderPage'),
      },
      // Where payment pages send the customer back to (Stripe's return URL): no secret in it.
      {
        path: 'order/return',
        ...page(() => import('./pages/shop/payment-pages.tsx'), 'PaymentReturnPage'),
      },
      // The simulated provider's payment page (the live demo's stand-in for Stripe's).
      {
        path: 'pay/:sessionId',
        ...page(() => import('./pages/shop/payment-pages.tsx'), 'DemoPaymentPage'),
      },
    ],
  },
]);

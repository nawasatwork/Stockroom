import { createBrowserRouter, Navigate } from 'react-router';
import { AppLayout } from './components/app-layout.tsx';
import { RequireAuth } from './components/require-auth.tsx';
import { RouteError } from './components/route-error.tsx';
import { AcceptInvitePage } from './pages/accept-invite-page.tsx';
import { ForgotPasswordPage, ResetPasswordPage } from './pages/auth/password-pages.tsx';
import { SignInPage } from './pages/auth/sign-in-page.tsx';
import { SignUpPage } from './pages/auth/sign-up-page.tsx';
import { VerifyEmailPage } from './pages/auth/verify-email-page.tsx';
import { HomePage } from './pages/home-page.tsx';
import { NotFoundPage } from './pages/not-found-page.tsx';
import { AuditPage } from './pages/org/audit-page.tsx';
import { InvitesPage } from './pages/org/invites-page.tsx';
import { MembersPage } from './pages/org/members-page.tsx';
import { NewOrderPage } from './pages/org/new-order-page.tsx';
import { NewProductPage } from './pages/org/new-product-page.tsx';
import { OrderPage } from './pages/org/order-page.tsx';
import { OrdersPage } from './pages/org/orders-page.tsx';
import { ProductPage } from './pages/org/product-page.tsx';
import { ProductsPage } from './pages/org/products-page.tsx';
import { SettingsPage } from './pages/org/settings-page.tsx';
import { OrgLayout } from './pages/org/org-layout.tsx';
import { SessionsPage } from './pages/sessions-page.tsx';
import { CartPage } from './pages/shop/cart-page.tsx';
import { CustomerOrderPage } from './pages/shop/customer-order-page.tsx';
import { ShopLayout } from './pages/shop/shop-layout.tsx';
import { ShopPage } from './pages/shop/shop-page.tsx';
import { StatusPage } from './pages/status-page.tsx';

// Paths used in emails (verify-email, reset-password, accept-invite, sign-in,
// forgot-password) are a contract with the API's email templates: don't rename them.
export const router = createBrowserRouter([
  {
    path: '/',
    element: <AppLayout />,
    // Shown instead of the page if rendering throws, so one bug can't blank the whole app.
    errorElement: <RouteError />,
    children: [
      { index: true, element: <HomePage /> },
      { path: 'status', element: <StatusPage /> },
      { path: 'sign-in', element: <SignInPage /> },
      { path: 'sign-up', element: <SignUpPage /> },
      { path: 'verify-email', element: <VerifyEmailPage /> },
      { path: 'forgot-password', element: <ForgotPasswordPage /> },
      { path: 'reset-password', element: <ResetPasswordPage /> },
      { path: 'accept-invite', element: <AcceptInvitePage /> },
      {
        element: <RequireAuth />,
        children: [
          { path: 'account/sessions', element: <SessionsPage /> },
          {
            path: 'orgs/:orgId',
            element: <OrgLayout />,
            children: [
              // A shop opens on its products, the work of every role.
              { index: true, element: <Navigate to="products" replace /> },
              { path: 'products', element: <ProductsPage /> },
              { path: 'products/new', element: <NewProductPage /> },
              { path: 'products/:productId', element: <ProductPage /> },
              { path: 'orders', element: <OrdersPage /> },
              { path: 'orders/new', element: <NewOrderPage /> },
              { path: 'orders/:orderId', element: <OrderPage /> },
              { path: 'members', element: <MembersPage /> },
              { path: 'invites', element: <InvitesPage /> },
              { path: 'audit', element: <AuditPage /> },
              { path: 'settings', element: <SettingsPage /> },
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
    element: <ShopLayout />,
    errorElement: <RouteError />,
    children: [
      { index: true, element: <ShopPage /> },
      { path: 'cart', element: <CartPage /> },
      { path: 'order', element: <CustomerOrderPage /> },
    ],
  },
]);

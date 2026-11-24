import { Panel } from '@devmoods/ui';
import { Outlet, type RouteObject } from 'react-router';

import { SignedOut } from './auth/AuthContext.js';
import {
  ForgotPasswordPage,
  LoginPage,
  MagicLinkPage,
  NewPasswordPage,
  OtpPage,
  VerifyEmailPage,
} from './auth/LoginPages.js';
import { SignUpPage } from './auth/SignUpPage.js';
import { Layout } from './components/Layout.js';
import { Seo } from './components/Seo.js';
import { BookingPage, bookingLoader } from './pages/BookingPage.js';
import { BookingsPage, bookingsLoader } from './pages/BookingsPage.js';
import { CabinPage, cabinLoader } from './pages/CabinPage.js';
import { CabinsPage, cabinsLoader } from './pages/CabinsPage.js';
import { ErrorPage } from './pages/ErrorPage.js';
import { HomePage, homeLoader } from './pages/HomePage.js';
import {
  MembershipPage,
  membershipLoader,
  WelcomePage,
} from './pages/MembershipPage.js';

function AuthLayout() {
  return (
    <div className="narrow">
      <Seo title="Log in" noIndex />
      <Panel padding="l">
        <SignedOut>
          <Outlet />
        </SignedOut>
      </Panel>
    </div>
  );
}

export const routes: RouteObject[] = [
  {
    element: <Layout />,
    errorElement: <ErrorPage />,
    children: [
      { index: true, loader: homeLoader, element: <HomePage /> },
      { path: 'cabins', loader: cabinsLoader, element: <CabinsPage /> },
      { path: 'cabins/:slug', loader: cabinLoader, element: <CabinPage /> },
      { path: 'bookings', loader: bookingsLoader, element: <BookingsPage /> },
      { path: 'bookings/:id', loader: bookingLoader, element: <BookingPage /> },
      {
        path: 'membership',
        loader: membershipLoader,
        element: <MembershipPage />,
      },
      { path: 'membership/welcome', element: <WelcomePage /> },
      { path: 'verify/email', element: <VerifyEmailPage /> },
      {
        path: 'auth',
        element: <AuthLayout />,
        children: [
          { path: 'login/:type?', element: <LoginPage /> },
          { path: 'signup', element: <SignUpPage /> },
          { path: 'forgot', element: <ForgotPasswordPage /> },
          { path: 'forgot/:token', element: <NewPasswordPage /> },
          { path: 'magic-link/otp', element: <OtpPage /> },
          { path: 'magic-link/:token', element: <MagicLinkPage /> },
        ],
      },
    ],
  },
];

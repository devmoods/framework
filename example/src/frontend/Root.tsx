import '@devmoods/ui/global.css';
import '@devmoods/ui/styles.css';
import './index.css';
import {
  ErrorBoundary,
  Panel,
  ResponsiveMobileAppHeader,
  ResponsiveMobileAppLayout,
  Stack,
  ThemeProvider,
  ToastProvider,
  createTheme,
} from '@devmoods/ui';
import {
  Helmet,
  type HelmetServerState,
  HelmetProvider,
} from '@devmoods/ui/helmet';
import { type ReactNode, StrictMode } from 'react';
import { Outlet, useRouteError, type RouteObject } from 'react-router';

import {
  ChooseNewPassword,
  ForgotPassword,
  Login,
  MagicLinkOtp,
  SignedOut,
  SignUp,
  VerifyEmail,
  VerifyMagicLink,
} from './Auth.js';
import { Logo } from './components/Logo.js';
import { fetch } from './fetch.js';
import { FrontPage } from './FrontPage.js';
import { SubscriptionSuccessPage } from './SubscriptionSuccessPage.js';

const theme = createTheme({
  colors: {
    base: '#ffffff',
  },
});

function ErrorElement() {
  const error: any = useRouteError();
  return (
    <Stack
      alignItems="center"
      justifyContent="center"
      style={{ maxWidth: 600, margin: '0 auto' }}
      className="dmk-padding-top-xl"
    >
      <Panel>
        <span className="dmk-text-headline">Internal error</span>
        <p className="dmk-margin-top-s">Something went wrong</p>

        <pre className="dmk-margin-top-l" style={{ overflow: 'scroll' }}>
          {error?.message}
        </pre>
      </Panel>
    </Stack>
  );
}

function AuthRoot() {
  return (
    <ResponsiveMobileAppLayout
      maxWidth="600px"
      header={
        <ResponsiveMobileAppHeader title={<Logo />}>
          <></>
        </ResponsiveMobileAppHeader>
      }
    >
      <Helmet title="Auth" />
      <SignedOut redirectSignedInTo="/">
        <Outlet />
      </SignedOut>
    </ResponsiveMobileAppLayout>
  );
}

export const routes: RouteObject[] = [
  {
    path: '/',
    loader: async () => {
      const response = await fetch('/subscriptions/plans');
      const plans = response.jsonData!;
      return { plans };
    },
    element: <FrontPage />,
    errorElement: <ErrorElement />,
  },
  {
    path: 'verify/email',
    element: <VerifyEmail />,
  },
  {
    path: 'subscribed',
    element: <SubscriptionSuccessPage />,
  },
  {
    path: '/auth',
    element: <AuthRoot />,
    errorElement: <ErrorElement />,
    children: [
      {
        path: 'magic-link/otp/',
        element: <MagicLinkOtp />,
      },
      {
        path: 'magic-link/:token',
        element: <VerifyMagicLink />,
      },
      {
        path: 'forgot/:token',
        element: <ChooseNewPassword />,
      },
      {
        path: 'forgot',
        element: <ForgotPassword />,
      },
      {
        path: 'login/:type?',
        element: <Login />,
      },
      {
        path: '*',
        index: true,
        element: <SignUp />,
      },
    ],
  },
];

interface RootProps {
  onHelmetServerState?: (state: HelmetServerState) => void;
  children: ReactNode;
}

export function Root({ children, onHelmetServerState }: RootProps) {
  return (
    <StrictMode>
      <HelmetProvider onServerState={onHelmetServerState}>
        <ErrorBoundary>
          <Helmet titleTemplate="%s - express-extras" />
          <ThemeProvider theme={theme}>
            <ToastProvider>{children}</ToastProvider>
          </ThemeProvider>
        </ErrorBoundary>
      </HelmetProvider>
    </StrictMode>
  );
}

import '@devmoods/ui/global.css';
import '@devmoods/ui/styles.css';

import './index.css';

import {
  ErrorBoundary,
  Panel,
  Stack,
  ThemeProvider,
  ToastProvider,
  createTheme,
} from '@devmoods/ui';
import { type ReactNode, StrictMode } from 'react';
import { Helmet, HelmetProvider } from 'react-helmet-async';
import { Outlet, useRouteError, type RouteObject } from 'react-router';

import {
  ChooseNewPassword,
  ForgotPassword,
  Login,
  SignedOut,
  SignUp,
  VerifyEmail,
  VerifyMagicLink,
} from './Auth.js';
import { fetch } from './fetch.js';
import { Logo } from './Logo.js';
import { PostsPage } from './PostsPage.js';
import { SubscriptionSuccessPage } from './SubscriptionSuccessPage.js';

const theme = createTheme({});

function ErrorElement() {
  const error: any = useRouteError();
  return (
    <Stack
      alignItems="center"
      justifyContent="center"
      style={{ height: '100vh', width: '100vw' }}
    >
      <Panel style={{ maxWidth: 500, margin: '0 auto' }}>
        <span className="dmk-text-headline">Internal error ❌</span>
        <p className="dmk-margin-top-s">Something went wrong</p>

        <pre className="dmk-margin-top-l" style={{ overflow: 'scroll' }}>
          {error.message}
        </pre>
      </Panel>
    </Stack>
  );
}

function AuthRoot() {
  return (
    <div style={{ maxWidth: 600, margin: '0 auto' }}>
      <Helmet title="Auth" />
      <SignedOut redirectSignedInTo="/">
        <Logo />
        <div className="dmk-margin-top-l">
          <Outlet />
        </div>
      </SignedOut>
    </div>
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
    element: <PostsPage />,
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
  helmetContext?: Record<string, any>;
  children: ReactNode;
}

export function Root({ children, helmetContext }: RootProps) {
  return (
    <StrictMode>
      <HelmetProvider context={helmetContext}>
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

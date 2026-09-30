import '@devmoods/ui/global.css';
import '@devmoods/ui/styles.css';
import './index.css';
import {
  Button,
  ErrorBoundary,
  Panel,
  ResponsiveMobileAppLayout,
  Stack,
  ThemeProvider,
  ToastProvider,
  createTheme,
} from '@devmoods/ui';
import { Helmet, HelmetProvider } from '@devmoods/ui/helmet';
import { type ComponentProps, type ReactNode, StrictMode } from 'react';
import { Link, Outlet, useRouteError, type RouteObject } from 'react-router';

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
import { SiteHeader } from './components/SiteHeader.js';
import { fetch } from './fetch.js';
import { FrontPage } from './FrontPage.js';
import { SubscriptionSuccessPage } from './SubscriptionSuccessPage.js';

const theme = createTheme({
  fonts: {
    base: "'DM Sans', 'Avenir Next', sans-serif",
  },
  colors: {
    base: '#fffdf9',
    primary: '#3d4fa3',
    secondary: '#f3dcaa',
    linkText: '#354794',
  },
});

function ErrorElement() {
  const error: any = useRouteError();
  return (
    <ResponsiveMobileAppLayout maxWidth="700px" header={<SiteHeader />}>
      <Stack paddingTop="xl" className="status-stage">
        <Panel padding="xl" className="status-panel">
          <Stack spacing="l">
            <h1>Something went wrong</h1>
            <p>We couldn't load this page.</p>
            <Button as="a" href="/">
              Back to reviews
            </Button>
            {error?.message && (
              <details>
                <summary>Technical details</summary>
                <pre>{error.message}</pre>
              </details>
            )}
          </Stack>
        </Panel>
      </Stack>
    </ResponsiveMobileAppLayout>
  );
}

function AuthRoot() {
  return (
    <ResponsiveMobileAppLayout
      maxWidth="700px"
      header={
        <SiteHeader
          action={
            <Button as={Link} to="/" variant="text" size="s">
              Back to reviews
            </Button>
          }
        />
      }
    >
      <Helmet title="Auth" />
      <Stack
        paddingTop="xl"
        paddingBottom="xl"
        spacing="l"
        className="auth-stage"
      >
        <h1>Account</h1>
        <Panel padding="l" className="auth-form-panel">
          <SignedOut redirectSignedInTo="/">
            <Outlet />
          </SignedOut>
        </Panel>
      </Stack>
    </ResponsiveMobileAppLayout>
  );
}

function VerificationPage() {
  return (
    <ResponsiveMobileAppLayout maxWidth="700px" header={<SiteHeader />}>
      <Stack paddingTop="xl">
        <Panel padding="l">
          <VerifyEmail />
        </Panel>
      </Stack>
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
    element: <VerificationPage />,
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

type HelmetServerStateCallback = NonNullable<
  ComponentProps<typeof HelmetProvider>['onServerState']
>;

export type HelmetServerState = Parameters<HelmetServerStateCallback>[0];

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

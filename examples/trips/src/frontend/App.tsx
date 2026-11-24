import '@devmoods/ui/global.css';
import '@devmoods/ui/styles.css';
import './index.css';
import {
  createTheme,
  ErrorBoundary,
  LocaleProvider,
  ThemeProvider,
  ToastProvider,
  useToast,
} from '@devmoods/ui';
import { StrictMode, useEffect } from 'react';
import {
  createBrowserRouter,
  Navigate,
  Outlet,
  RouterProvider,
  useLocation,
} from 'react-router';

import { checkSession } from './account.js';
import { getStatus } from './api.js';
import { ErrorPage } from './pages/ErrorPage.js';
import { ExpensesPage } from './pages/ExpensesPage.js';
import { JoinPage } from './pages/JoinPage.js';
import { LoginLinkPage, LoginPage } from './pages/LoginPage.js';
import { PackingPage } from './pages/PackingPage.js';
import { PeoplePage } from './pages/PeoplePage.js';
import { PlanPage } from './pages/PlanPage.js';
import { ProfilePage } from './pages/ProfilePage.js';
import { TripLayout } from './pages/TripLayout.js';
import { TripsPage } from './pages/TripsPage.js';
import { expired, useUser } from './session.js';
import { onSyncProblem, sync } from './sync.js';
import { forgetIfGone, syncEverything } from './trips.js';

const theme = createTheme({
  fonts: {
    // Nothing to download, so it looks the same offline
    base: "system-ui, -apple-system, 'Segoe UI', sans-serif",
  },
  colors: {
    primary: '#c2410c',
    secondary: '#1e4a6d',
  },
  borderRadius: { s: '6px', m: '10px' },
});

async function catchUp() {
  try {
    await checkSession();
    await syncEverything();
  } catch (error) {
    if (getStatus(error) === 401) {
      expired.set(true);
    }
    // Otherwise there is no coverage. We try again later.
  }
}

/** Keeps the device up to date, and tells the user when that goes wrong. */
function Background() {
  const toast = useToast();
  const user = useUser();

  useEffect(() => {
    void catchUp();
    const onWake = () => void catchUp();
    window.addEventListener('online', onWake);
    window.addEventListener('focus', onWake);
    return () => {
      window.removeEventListener('online', onWake);
      window.removeEventListener('focus', onWake);
    };
  }, [user?.id]);

  useEffect(
    () =>
      onSyncProblem((problem) => {
        if (problem.type === 'loggedOut') {
          expired.set(true);
        } else if (problem.type === 'noAccess') {
          forgetIfGone(problem.tripId).then(
            (trip) => {
              // Nobody needs to hear that about what they deleted themselves
              if (trip && sync.get(trip.id, 'trips', trip.id)) {
                toast({
                  title: `You are not on ${trip.name} any more`,
                  description: 'It is deleted, or you are removed from it.',
                  intent: 'warning',
                });
              }
            },
            () => {
              // No coverage. It happens again on the next sync.
            },
          );
        } else {
          toast({
            title: 'A change could not be saved',
            description: problem.reason,
            intent: 'error',
            duration: 10_000,
          });
        }
      }),
    [toast],
  );

  return null;
}

/** For pages that need to know who it is. Not for the server to say: offline. */
function RequireUser() {
  const user = useUser();
  const { pathname } = useLocation();
  return user ? (
    <Outlet />
  ) : (
    <Navigate
      to={`/login?${new URLSearchParams({ next: pathname })}`}
      replace
    />
  );
}

const router = createBrowserRouter([
  {
    errorElement: <ErrorPage />,
    children: [
      { path: 'login', element: <LoginPage /> },
      { path: 'login/:token', element: <LoginLinkPage /> },
      {
        element: <RequireUser />,
        children: [
          { index: true, element: <TripsPage /> },
          { path: 'profile', element: <ProfilePage /> },
          { path: 'join/:token', element: <JoinPage /> },
          {
            path: 'trips/:tripId',
            element: <TripLayout />,
            children: [
              { index: true, element: <PackingPage /> },
              { path: 'plan', element: <PlanPage /> },
              { path: 'expenses', element: <ExpensesPage /> },
              { path: 'people', element: <PeoplePage /> },
            ],
          },
        ],
      },
      { path: '*', element: <Navigate to="/" replace /> },
    ],
  },
]);

export function App() {
  return (
    <StrictMode>
      <ErrorBoundary>
        <LocaleProvider locale="en-GB">
          <ThemeProvider theme={theme} allowDarkMode respectDefaultDarkMode>
            <ToastProvider>
              <Background />
              <RouterProvider router={router} />
            </ToastProvider>
          </ThemeProvider>
        </LocaleProvider>
      </ErrorBoundary>
    </StrictMode>
  );
}

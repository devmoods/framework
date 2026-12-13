import '@devmoods/ui/global.css';
import '@devmoods/ui/styles.css';
import './index.css';
import {
  Alert,
  Button,
  CircularProgress,
  ConfirmProvider,
  createTheme,
  DarkModeSwitch,
  DropdownMenu,
  ErrorBoundary,
  Loader,
  LocaleProvider,
  ResponsiveSidebarAppHeader,
  ResponsiveSidebarAppLayout,
  ResponsiveSidebarAppSidebarMenuItem,
  ResponsiveSidebarAppSidebarSection,
  Stack,
  ThemeProvider,
  ToastProvider,
} from '@devmoods/ui';
import { StrictMode, Suspense, useState, type ReactNode } from 'react';
import { FateClient } from 'react-fate';
import {
  createBrowserRouter,
  NavLink,
  Outlet,
  RouterProvider,
  useLocation,
  useRouteError,
} from 'react-router';

import { errorMessage, isLoggedOut } from './errors.js';
import { createClient } from './fate.js';
import { LoginLinkPage, LoginPage } from './pages/LoginPage.js';
import { MyTasksPage } from './pages/MyTasksPage.js';
import { ProjectPage } from './pages/ProjectPage.js';
import { ProjectsPage } from './pages/ProjectsPage.js';
import { TaskPage } from './pages/TaskPage.js';
import { RequireSession, useSession } from './session.js';

const theme = createTheme({
  fonts: { base: "system-ui, -apple-system, 'Segoe UI', sans-serif" },
  colors: { primary: '#15803d', secondary: '#b45309' },
});

function Spinner() {
  return (
    <Stack alignItems="center" padding="xl">
      <Loader delay={300}>
        <CircularProgress />
      </Loader>
    </Stack>
  );
}

/** What a page shows when its fate request fails. */
function ErrorView({ error, retry }: { error: unknown; retry?: () => void }) {
  return (
    <Stack padding="l" spacing="m">
      <Alert intent="error" title="Could not load the page">
        {errorMessage(error)}
      </Alert>
      {isLoggedOut(error) ? (
        // The page asks who is logged in again, and shows the login
        <Button onClick={() => window.location.reload()}>Log in</Button>
      ) : retry ? (
        <Button variant="outlined" onClick={retry}>
          Try again
        </Button>
      ) : null}
    </Stack>
  );
}

function BoundaryFallback({
  error,
  resetErrorBoundary,
}: {
  error: Error;
  resetErrorBoundary: () => void;
}) {
  return <ErrorView error={error} retry={resetErrorBoundary} />;
}

/**
 * fate suspends while it loads and throws when it fails, so every page is in
 * a Suspense and an ErrorBoundary. A new page starts with a new boundary.
 */
function Boundary({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  return (
    <ErrorBoundary key={pathname} fallback={BoundaryFallback}>
      <Suspense fallback={<Spinner />}>{children}</Suspense>
    </ErrorBoundary>
  );
}

function Shell() {
  const { user, logOut } = useSession();
  return (
    <ResponsiveSidebarAppLayout
      // On phones the header puts its children under the logo
      headerHeight={['120px', '64px', '64px']}
      header={
        <ResponsiveSidebarAppHeader logo={<strong>Dugnad</strong>}>
          <Stack horizontal inline spacing="s" alignItems="center">
            <DarkModeSwitch />
            <DropdownMenu
              label={user.name}
              buttonProps={{ variant: 'text' }}
              items={[{ label: 'Log out', action: () => void logOut() }]}
            />
          </Stack>
        </ResponsiveSidebarAppHeader>
      }
      sidebar={
        <ResponsiveSidebarAppSidebarSection title="Dugnad">
          <ResponsiveSidebarAppSidebarMenuItem as={NavLink} to="/" end>
            Projects
          </ResponsiveSidebarAppSidebarMenuItem>
          <ResponsiveSidebarAppSidebarMenuItem as={NavLink} to="/me">
            My tasks
          </ResponsiveSidebarAppSidebarMenuItem>
        </ResponsiveSidebarAppSidebarSection>
      }
    >
      <Boundary>
        <Outlet />
      </Boundary>
    </ResponsiveSidebarAppLayout>
  );
}

/** A new fate client per login, so one user never sees the cache of another. */
function LoggedIn() {
  const { user } = useSession();
  const [client] = useState(createClient);
  return (
    <FateClient key={user.id} client={client}>
      <Shell />
    </FateClient>
  );
}

function RouteError() {
  return <ErrorView error={useRouteError()} />;
}

const router = createBrowserRouter([
  { path: '/login/:token', element: <LoginLinkPage /> },
  {
    errorElement: <RouteError />,
    element: (
      <RequireSession
        login={<LoginPage />}
        loading={<Spinner />}
        failed={(retry) => (
          <ErrorView error={new TypeError('offline')} retry={retry} />
        )}
      >
        <LoggedIn />
      </RequireSession>
    ),
    children: [
      { path: '/', element: <ProjectsPage /> },
      { path: '/me', element: <MyTasksPage /> },
      { path: '/projects/:projectId', element: <ProjectPage /> },
      { path: '/projects/:projectId/tasks/:taskId', element: <TaskPage /> },
    ],
  },
]);

export function App() {
  return (
    <StrictMode>
      <LocaleProvider locale="en-GB">
        <ThemeProvider theme={theme} allowDarkMode respectDefaultDarkMode>
          <ToastProvider>
            <ConfirmProvider>
              <RouterProvider router={router} />
            </ConfirmProvider>
          </ToastProvider>
        </ThemeProvider>
      </LocaleProvider>
    </StrictMode>
  );
}

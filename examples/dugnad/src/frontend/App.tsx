import '@devmoods/ui/global.css';
import '@devmoods/ui/styles.css';
import './index.css';
import {
  ConfirmProvider,
  createTheme,
  LocaleProvider,
  ThemeProvider,
  ToastProvider,
  useQuery,
} from '@devmoods/ui';
import { StrictMode } from 'react';
import {
  createBrowserRouter,
  RouterProvider,
  useOutletContext,
  useRouteError,
} from 'react-router';

import { csrfFetch } from './api.js';
import { type Pages } from './LoggedIn.js';
import { LoginLinkPage, LoginPage } from './pages/LoginPage.js';
import { ErrorView, Spinner } from './PageState.js';
import { RequireSession } from './session.js';

// A second Suspense around the one for fate can delay the first page by 300 ms.
function SessionPages() {
  const app = useQuery(() => {
    // The first fate POST shares this request or retries a failed preload.
    void csrfFetch.preloadToken().catch(() => {});
    return import('./LoggedIn.js');
  }, []);
  if (app.lastError) {
    // Reload the HTML too, in case a deploy changed the file name.
    return (
      <ErrorView error={app.lastError} retry={() => window.location.reload()} />
    );
  }
  if (!app.data) {
    return <Spinner />;
  }

  const { LoggedIn } = app.data;
  return <LoggedIn />;
}

function Page({ name }: { name: keyof Pages }) {
  const Component = useOutletContext<Pages>()[name];
  return <Component />;
}

const theme = createTheme({
  fonts: { base: "system-ui, -apple-system, 'Segoe UI', sans-serif" },
  colors: { primary: '#15803d', secondary: '#b45309' },
});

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
        failed={(retry, isRetrying) => (
          <ErrorView
            error={new TypeError('offline')}
            retry={retry}
            isRetrying={isRetrying}
          />
        )}
      >
        <SessionPages />
      </RequireSession>
    ),
    children: [
      { path: '/', element: <Page name="ProjectsPage" /> },
      { path: '/me', element: <Page name="MyTasksPage" /> },
      { path: '/projects/:projectId', element: <Page name="ProjectPage" /> },
      {
        path: '/projects/:projectId/tasks/:taskId',
        element: <Page name="TaskPage" />,
      },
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

// oxlint-disable-next-line import/order
import 'vite/modulepreload-polyfill';
// oxlint-disable-next-line import/order
import { hydrateRoot } from 'react-dom/client';
import { createBrowserRouter, RouterProvider } from 'react-router';

import { AuthProvider } from './frontend/auth/AuthContext.js';
import { Root } from './frontend/Root.js';
import { routes } from './frontend/routes.js';

const router = createBrowserRouter(routes);

// Root imports the app styles, so they are ready once this module runs.
const foucStyle = document.getElementById('fouc');
if (foucStyle) {
  foucStyle.textContent = '';
}

hydrateRoot(
  document.getElementById('root') as HTMLElement,
  <Root>
    <AuthProvider currentUser={window.store.user}>
      <RouterProvider router={router} />
    </AuthProvider>
  </Root>,
);

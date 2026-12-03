// oxlint-disable-next-line import/order
import '@vitejs/plugin-react/preamble';
// oxlint-disable-next-line import/order
import 'vite/modulepreload-polyfill';
// oxlint-disable-next-line import/order
import { hydrateRoot } from 'react-dom/client';
import { createBrowserRouter, RouterProvider } from 'react-router';

import { Document } from './frontend/Document.js';
import { routes } from './frontend/routes.js';

const router = createBrowserRouter(routes);

hydrateRoot(
  document,
  <Document store={window.store}>
    <RouterProvider router={router} />
  </Document>,
);

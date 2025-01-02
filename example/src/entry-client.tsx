// eslint-disable-next-line import/order
import 'vite/modulepreload-polyfill';

// eslint-disable-next-line import/order
import { hydrateRoot } from 'react-dom/client';

import { createBrowserRouter, RouterProvider } from 'react-router';

import { Root, routes } from './frontend/Root.js';

if (typeof (window as any).global === 'undefined') {
  (window as any).global = window;
}

const router = createBrowserRouter(routes);

hydrateRoot(
  document.getElementById('root') as HTMLElement,
  <Root>
    <RouterProvider router={router} />
  </Root>,
);

import { createRoot } from 'react-dom/client';
import { RouterProvider, createBrowserRouter } from 'react-router';

import { getRouterBasename } from './basename.js';
import { preloadPage } from './web/preload.js';
import { queryClient, Root } from './web/Root.js';
import { routes } from './web/router.js';

const basename = document
  .querySelector('meta[name="x-basename"]')
  ?.getAttribute('content');
const router = createBrowserRouter(routes, {
  basename: getRouterBasename(basename ?? ''),
});

const databaseName = document
  .querySelector('meta[name="x-database"]')
  ?.getAttribute('content');

// A page template of the app can be without it
if (databaseName) {
  preloadPage(queryClient, databaseName, router.state);
}

createRoot(document.getElementById('root') as HTMLElement).render(
  <Root>
    <RouterProvider router={router} />
  </Root>,
);

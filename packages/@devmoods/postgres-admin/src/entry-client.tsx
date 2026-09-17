import { createRoot } from 'react-dom/client';
import { RouterProvider, createBrowserRouter } from 'react-router';

import { getRouterBasename } from './basename.js';
import { Root } from './web/Root.js';
import { routes } from './web/router.js';

const basename = document
  .querySelector('meta[name="x-basename"]')
  ?.getAttribute('content');
const router = createBrowserRouter(routes, {
  basename: getRouterBasename(basename ?? ''),
});

createRoot(document.getElementById('root') as HTMLElement).render(
  <Root>
    <RouterProvider router={router} />
  </Root>,
);

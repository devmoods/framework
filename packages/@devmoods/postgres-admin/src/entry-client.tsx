import { createRoot } from 'react-dom/client';
import { RouterProvider, createBrowserRouter } from 'react-router';

import { Root } from './web/Root.js';
import { routes } from './web/router.js';

const router = createBrowserRouter(routes, {
  basename: `/${
    document
      .querySelector('meta[name="x-basename"]')
      ?.getAttribute('content') ?? ''
  }`,
});

createRoot(document.getElementById('root') as HTMLElement).render(
  <Root>
    <RouterProvider router={router} />
  </Root>,
);

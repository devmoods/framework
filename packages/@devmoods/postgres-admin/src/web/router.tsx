import { type RouteObject } from 'react-router';

import { App } from './App.js';
import { ErrorPage } from './ErrorPage.js';
import { OverviewPage } from './OverviewPage.js';
import { TableRowsPage } from './TableRowsPage.js';

export const routes: RouteObject[] = [
  {
    path: '/',
    element: <App />,
    errorElement: <ErrorPage />,
    children: [
      {
        path: ':tableId/*',
        element: <TableRowsPage />,
        errorElement: <ErrorPage />,
      },
      {
        index: true,
        element: <OverviewPage />,
      },
    ],
  },
];

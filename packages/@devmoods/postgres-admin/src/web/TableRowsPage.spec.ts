import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router';

import { Root } from './Root.js';
import { defaultConfig, type TableConfig } from './state.js';
import { TableRowsPage } from './TableRowsPage.js';

const widgets = vi.hoisted(() => ({ loaded: false }));

vi.mock(import('./columnWidgets.js'), async (importOriginal) => {
  widgets.loaded = true;
  return importOriginal();
});

const table = {
  tableId: 'public.bookings',
  primaryKey: 'id',
  columnMetadata: {
    user_id: { foreignKeys: [{ tableId: 'public.users' }] },
  },
};

const columns: TableConfig['columns'] = {
  id: { displayName: 'ID', displayType: 'number', visible: false },
  user_id: {
    displayName: 'Guest',
    displayType: 'format-string',
    valueTemplate: 'User {{ user_id }}',
    visible: true,
  },
  paid: { displayName: 'Paid', displayType: 'yes-no', visible: true },
};

vi.mock(import('./state.js'), async (importOriginal) => ({
  ...(await importOriginal()),
  useSetTableConfig: () => vi.fn(),
  useTableConfig: () => ({
    [table.tableId]: { ...defaultConfig, columns, search: 'alice' },
  }),
}));

vi.mock('./queries.js', () => ({
  useDatabase: () => ({
    data: {
      tables: { [table.tableId]: table },
      rowCounts: { [table.tableId]: 2 },
      estimatedRowCounts: new Set(),
    },
  }),
  useTableRows: () => ({
    data: [
      { id: 42, user_id: 'a/b', paid: false },
      { id: 43, user_id: null, paid: true },
    ],
  }),
  useMatchingRowCount: () => ({ data: { count: 2, isLimited: false } }),
  useDeleteTableRowMutation: () => ({ isPending: false }),
}));

function renderRows() {
  const route = createElement(Route, {
    path: '/:tableId/*',
    element: createElement(TableRowsPage),
  });
  const page = createElement(
    MemoryRouter,
    { initialEntries: ['/public.bookings'] },
    createElement(Routes, null, route),
  );

  // oxlint-disable-next-line react/no-children-prop -- no JSX in .spec.ts
  return renderToStaticMarkup(createElement(Root, { children: page }));
}

test('listing rows does not load the form widgets', () => {
  renderRows();

  expect(widgets.loaded).toBe(false);
});

test('search results use the visible columns and their display settings', () => {
  const html = renderRows();
  const cells = Array.from(html.matchAll(/<td>(.*?)<\/td>/g), ([, cell]) =>
    cell.replaceAll(/<[^>]+>/g, ''),
  );

  expect(cells).toEqual([
    'User a/b',
    'No',
    'EditDelete',
    'NULL',
    'Yes',
    'EditDelete',
  ]);
  expect(html).toContain('href="/public.users/edit/a%2Fb"');
  expect(html).toContain('href="/public.bookings/edit/42"');
});

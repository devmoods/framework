import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';

import { Root } from './Root.js';
import { defaultConfig, type TableConfig } from './state.js';
import { TableRowsPage } from './TableRowsPage.js';

const widgets = vi.hoisted(() => ({ loaded: false }));

vi.mock(import('react-router'), async (importOriginal) => {
  const router = await importOriginal();
  return { ...router, useLocation: vi.fn(router.useLocation) };
});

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

function renderRows(search = '') {
  const route = createElement(Route, {
    path: '/:tableId/*',
    element: createElement(TableRowsPage),
  });
  const page = createElement(
    MemoryRouter,
    { initialEntries: [`/public.bookings${search}`] },
    createElement(Routes, null, route),
  );

  // oxlint-disable-next-line react/no-children-prop -- no JSX in .spec.ts
  return renderToStaticMarkup(createElement(Root, { children: page }));
}

test('listing rows does not load the form widgets', () => {
  renderRows();

  expect(widgets.loaded).toBe(false);
});

test('Edit keeps the list filters and foreign key links leave them out', () => {
  const html = renderRows(
    '?filter=paid%3Ais%3Afalse&filter=user_id%3Anot-null',
  );

  expect(html).toContain(
    'href="/public.bookings/edit/42?filter=paid%3Ais%3Afalse&amp;filter=user_id%3Anot-null"',
  );
  expect(html).toContain('href="/public.users/edit/a%2Fb"');
});

test('the list reads the location once for all Edit links', () => {
  vi.mocked(useLocation).mockClear();

  renderRows();

  expect(useLocation).toHaveBeenCalledTimes(1);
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

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, Suspense } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router';

import { fetchTableRow } from './api.client.js';
import { RowEditorModal } from './EditorModals.js';
import { forms } from './LazyForm.js';

import { type TableDefinition } from '../types.js';

vi.mock('./api.client.js', () => ({
  fetchTableRow: vi.fn(async () => ({ jsonData: { id: 42 } })),
}));

vi.mock('./state.js', () => ({ useTableConfig: () => ({}) }));

test('editing starts the form download before the row arrives', async () => {
  const client = new QueryClient();
  const table = { tableId: 'public.bookings' } as TableDefinition;
  const route = createElement(Route, {
    path: '/edit/:pk',
    element: createElement(RowEditorModal, { table }),
  });
  const page = createElement(
    MemoryRouter,
    { initialEntries: ['/edit/42'] },
    createElement(Routes, null, route),
  );

  // Read the query state while the first render is suspended on the row.
  renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(Suspense, { fallback: null }, page),
    ),
  );
  const formStatus = client.getQueryState(forms.queryKey)?.fetchStatus;

  await vi.dynamicImportSettled();

  expect(fetchTableRow).toHaveBeenCalledWith(table.tableId, '42');
  expect(formStatus).toBe('fetching');
});

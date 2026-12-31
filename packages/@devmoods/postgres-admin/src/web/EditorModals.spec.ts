import {
  QueryClient,
  QueryClientProvider,
  skipToken,
} from '@tanstack/react-query';
import { createElement, type ReactNode, Suspense } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router';

import { fetchRowReferences, fetchTableRow } from './api.client.js';
import { RowEditorModal } from './EditorModals.js';
import { forms } from './LazyForm.js';

import { type TableDefinition } from '../types.js';

vi.mock('./api.client.js', () => ({
  fetchTableRow: vi.fn(async () => ({ jsonData: { id: 42 } })),
  fetchRowReferences: vi.fn(async () => ({ jsonData: [] })),
}));

vi.mock('./state.js', () => ({ useTableConfig: () => ({}) }));

vi.mock('@devmoods/ui', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Modal: ({ children }: { children: ReactNode }) => children,
}));

const users = 'public.users';
const bookings = 'public.bookings';

function renderEditor(client: QueryClient, tableId: string, path = '/edit/42') {
  client.setQueryData(['database'], {
    tables: {
      [users]: { belongsTo: [] },
      [bookings]: { belongsTo: [{ belongsToTableId: users }] },
    },
  });
  const table = { tableId } as TableDefinition;
  const route = createElement(Route, {
    path: '/edit/:pk?',
    element: createElement(RowEditorModal, { table }),
  });
  const page = createElement(
    MemoryRouter,
    { initialEntries: [path] },
    createElement(Routes, null, route),
  );

  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(Suspense, { fallback: null }, page),
    ),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

test('editing starts the form download before the row arrives', async () => {
  const client = new QueryClient();
  renderEditor(client, bookings);
  const formStatus = client.getQueryState(forms.queryKey)?.fetchStatus;

  await vi.dynamicImportSettled();

  expect(fetchTableRow).toHaveBeenCalledWith(bookings, '42');
  expect(formStatus).toBe('fetching');
});

test('the references query is ready while the row loads', async () => {
  const client = new QueryClient();
  renderEditor(client, users);
  const references = client.getQueryCache().find({
    queryKey: ['tables', users, 'references', '42'],
  });

  // A static render does not subscribe. Start the query as the browser would.
  const pending = references?.fetch();

  expect(fetchRowReferences).toHaveBeenCalledWith(users, '42');
  expect(
    client.getQueryState(['tables', users, 'rows', '42'])?.fetchStatus,
  ).toBe('fetching');

  await pending;
  await vi.dynamicImportSettled();
});

test('the editor offers a retry if the references fail before the row arrives', async () => {
  const client = new QueryClient();
  const request = client.query({
    queryKey: ['tables', users, 'references', '42'],
    queryFn: async () => {
      throw new Error('offline');
    },
  });

  await expect(request).rejects.toThrow('offline');

  client.setQueryData(['tables', users, 'rows', '42'], { id: 42 });

  const html = renderEditor(client, users);
  await vi.dynamicImportSettled();

  expect(html).toContain('Try again');
});

test.each([
  { table: users, path: '/edit', pk: null },
  { table: bookings, path: '/edit/42', pk: '42' },
])('skips references for $table at $path', async ({ table, path, pk }) => {
  const client = new QueryClient();
  client.setQueryData(['tables', table, 'rows', pk], {});

  const html = renderEditor(client, table, path);
  const references = client.getQueryCache().findAll({
    queryKey: ['tables', table, 'references'],
    predicate: (query) => query.options.queryFn !== skipToken,
  });

  await vi.dynamicImportSettled();

  expect(references).toHaveLength(0);
  expect(html).not.toContain('Rows that point to this row');
});

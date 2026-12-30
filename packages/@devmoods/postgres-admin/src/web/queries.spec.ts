import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { fetchMatchingRowCount, fetchTableRows } from './api.client.js';
import { useMatchingRowCount, useTableRows } from './queries.js';

vi.mock('./api.client.js', () => ({
  fetchTableRows: vi.fn(async () => ({ jsonData: [] })),
  fetchMatchingRowCount: vi.fn(async () => ({
    jsonData: { count: 0, isLimited: false },
  })),
}));

const table = 'public.bookings';
const filters = ['status:is:confirmed'];

function List({ search }: { search: string }) {
  useTableRows(table, { page: 1, limit: 10, order: [], filters, search });
  useMatchingRowCount(table, filters, search, { enabled: true });

  return null;
}

test('short searches share the list and count for the same filters', async () => {
  // Give the list data so the static render does not suspend.
  const client = new QueryClient({
    defaultOptions: { queries: { initialData: [] } },
  });

  for (const search of ['', 'a', 'al', 'ali', 'alice']) {
    renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(List, { search }),
      ),
    );
  }

  // Run each distinct query once.
  for (const query of client.getQueryCache().getAll()) {
    await query.fetch();
  }

  const searches = ['', 'ali', 'alice'];

  expect(vi.mocked(fetchTableRows).mock.calls).toEqual(
    searches.map((search) => [table, [], 10, 1, search, filters]),
  );
  expect(vi.mocked(fetchMatchingRowCount).mock.calls).toEqual(
    searches.map((search) => [table, filters, search]),
  );
});

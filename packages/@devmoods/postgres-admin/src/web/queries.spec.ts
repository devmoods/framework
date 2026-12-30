import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, Suspense } from 'react';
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
const confirmed = ['status:is:confirmed'];

beforeEach(() => {
  vi.resetAllMocks();
});

function List({ search, filters }: { search: string; filters: string[] }) {
  const { data: rows } = useTableRows(table, {
    page: 1,
    limit: 10,
    order: [],
    filters,
    search,
  });
  const { data: count } = useMatchingRowCount(table, filters, search, {
    enabled: true,
  });

  return `${rows.length} of ${count?.count ?? '?'}`;
}

function renderList(client: QueryClient, search: string, filters: string[]) {
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(
        Suspense,
        { fallback: null },
        createElement(List, { search, filters }),
      ),
    ),
  );
}

test('short searches share the list and count for the same filters', async () => {
  // Give the list data so the static render does not suspend.
  const client = new QueryClient({
    defaultOptions: { queries: { initialData: [] } },
  });

  for (const search of ['', 'a', 'al', 'ali', 'alice']) {
    renderList(client, search, confirmed);
  }

  // Run each distinct query once.
  for (const query of client.getQueryCache().getAll()) {
    await query.fetch();
  }

  const searches = ['', 'ali', 'alice'];

  expect(vi.mocked(fetchTableRows).mock.calls).toEqual(
    searches.map((search) => [table, [], 10, 1, search, confirmed]),
  );
  expect(vi.mocked(fetchMatchingRowCount).mock.calls).toEqual(
    searches.map((search) => [table, confirmed, search]),
  );
});

test('a short search without filters only requests the rows', () => {
  renderList(new QueryClient(), 'al', []);

  expect(fetchTableRows).toHaveBeenCalledWith(table, [], 10, 1, '', []);
  expect(fetchMatchingRowCount).not.toHaveBeenCalled();
});

test('the rows still render if the count fails', async () => {
  const client = new QueryClient();
  vi.mocked(fetchMatchingRowCount).mockRejectedValueOnce(new Error('offline'));

  renderList(client, 'alice', []);
  const queries = client.getQueryCache().getAll();
  await Promise.allSettled(queries.map((query) => query.promise!));

  expect(fetchMatchingRowCount).toHaveBeenCalledTimes(1);
  expect(renderList(client, 'alice', [])).toBe('0 of ?');
});

test.each([
  { search: 'ali', filters: [], expected: 'ali' },
  { search: 'al', filters: confirmed, expected: '' },
])(
  'counts $search with $filters while the rows load',
  async ({ search, filters, expected }) => {
    const client = new QueryClient();

    renderList(client, search, filters);
    renderList(client, search, filters);

    expect(fetchTableRows).toHaveBeenCalledTimes(1);
    expect(vi.mocked(fetchMatchingRowCount).mock.calls).toEqual([
      [table, filters, expected],
    ]);

    const queries = client.getQueryCache().getAll();
    await Promise.all(queries.map((query) => query.promise!));

    expect(renderList(client, search, filters)).toBe('0 of 0');
  },
);

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, Suspense } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createMemoryRouter } from 'react-router';

import {
  fetchMatchingRowCount,
  fetchTableRows,
  fetchTables,
} from './api.client.js';
import { preloadPage } from './preload.js';
import { useTableRows } from './queries.js';
import { defaultConfig } from './state.js';

vi.mock('./api.client.js', () => ({
  fetchTables: vi.fn(),
  fetchTableRows: vi.fn(),
  fetchMatchingRowCount: vi.fn(async () => ({
    jsonData: { count: 0, isLimited: false },
  })),
}));

const users = 'public.users';
const fresh = { freshSchema: true };
const savedConfig = {
  sortBy: ['-name'],
  page: 3,
  limit: 50,
  search: 'alice',
};

beforeEach(() => {
  vi.mocked(fetchMatchingRowCount).mockClear();
  vi.mocked(fetchTables)
    .mockReset()
    .mockResolvedValue({} as never);
  vi.mocked(fetchTableRows)
    .mockReset()
    .mockResolvedValue({ jsonData: [{ id: 1 }] } as never);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function save(text: string) {
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => (key === 'tableConfig:app' ? text : null),
  });
}

function open(path: string, state?: unknown) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const [pathname, search = ''] = path.split('?');
  const router = createMemoryRouter(
    [{ path: '/', children: [{ path: ':tableId/*' }, { index: true }] }],
    { initialEntries: [{ pathname, search, state }] },
  );

  preloadPage(client, 'app', router.state);
  return client;
}

const settle = () => new Promise((resolve) => setTimeout(resolve));

function List() {
  const { page, limit, search, sortBy: order } = defaultConfig;
  const options = { page, limit, search, order, filters: [] };

  return `${useTableRows(users, options).data.length} rows`;
}

function renderList(client: QueryClient) {
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(Suspense, { fallback: 'loading' }, createElement(List)),
    ),
  );
}

test('asks for the tables first, and then for the rows the list shows', async () => {
  const client = open(`/${users}`);

  expect(vi.mocked(fetchTableRows).mock.calls).toEqual([
    [users, [], 10, 1, '', [], fresh],
  ]);
  expect(vi.mocked(fetchTables).mock.invocationCallOrder[0]).toBeLessThan(
    vi.mocked(fetchTableRows).mock.invocationCallOrder[0],
  );

  expect(renderList(client)).toContain('loading');

  await settle();

  expect(renderList(client)).toBe('1 rows');
  expect(fetchTableRows).toHaveBeenCalledTimes(1);
});

test('uses the saved settings of the table, also below its path', () => {
  save(JSON.stringify({ state: { config: { [users]: savedConfig } } }));

  open(`/${users}/edit/1`);
  open('/public.cabins');

  expect(vi.mocked(fetchTableRows).mock.calls).toEqual([
    [users, ['-name'], 50, 3, 'alice', [], fresh],
    ['public.cabins', [], 10, 1, '', [], fresh],
  ]);
});

test('with filters, the saved page and search are not used', () => {
  save(JSON.stringify({ state: { config: { [users]: savedConfig } } }));
  const filter = 'name:is:Ann';

  open(`/${users}?filter=${filter}&filter=${filter}`);
  open(`/${users}?filter=${filter}`, { search: 'bob' });

  expect(vi.mocked(fetchTableRows).mock.calls).toEqual([
    [users, ['-name'], 50, 1, '', [filter], fresh],
    [users, ['-name'], 50, 1, 'bob', [filter], fresh],
  ]);
});

test('counts the matching rows when the tables are here, also if the rows are slow', async () => {
  const tables = Promise.withResolvers<never>();
  vi.mocked(fetchTables).mockReturnValue(tables.promise);
  vi.mocked(fetchTableRows).mockReturnValue(new Promise(() => {}));
  const filter = 'name:is:Ann';

  open(`/${users}?filter=${filter}`);
  open(`/${users}`);
  open(`/public.nope?filter=${filter}`);
  await settle();

  expect(fetchMatchingRowCount).not.toHaveBeenCalled();

  tables.resolve({ jsonData: { tables: [{ tableId: users }] } } as never);
  await settle();

  expect(vi.mocked(fetchMatchingRowCount).mock.calls).toEqual([
    [users, [filter], ''],
  ]);
});

test('settings that are not JSON are ignored', () => {
  save('{');

  open(`/${users}`);

  expect(fetchTableRows).toHaveBeenCalledWith(users, [], 10, 1, '', [], fresh);
});

test('the overview loads nothing early', () => {
  open('/');

  expect(fetchTables).not.toHaveBeenCalled();
  expect(fetchTableRows).not.toHaveBeenCalled();
});

test('the list asks again if the early rows failed before the tables came', async () => {
  vi.mocked(fetchTables).mockReturnValue(new Promise(() => {}));
  vi.mocked(fetchTableRows).mockRejectedValueOnce(new Error('offline'));
  const client = open(`/${users}`);
  await settle();

  expect(renderList(client)).toContain('loading');
  expect(fetchTableRows).toHaveBeenCalledTimes(2);
  expect(vi.mocked(fetchTableRows).mock.lastCall).toHaveLength(6);
});

test('an error after the tables came is kept for the list', async () => {
  const error = new Error('offline');
  vi.mocked(fetchTableRows).mockImplementationOnce(async () => {
    await settle();
    throw error;
  });
  const client = open(`/${users}`);
  await settle();
  await settle();

  const states = client.getQueryCache().findAll({ queryKey: ['tables'] });

  expect(states.map((query) => query.state.error)).toEqual([error]);
  expect(fetchTableRows).toHaveBeenCalledTimes(1);
});

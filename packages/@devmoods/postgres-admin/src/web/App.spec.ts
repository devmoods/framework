import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { useStore } from 'zustand';

import { App } from './App.js';
import { type createTableConfigStore } from './state.js';

type Store = ReturnType<typeof createTableConfigStore>;

const table = {
  tableId: 'public.team members',
  tableName: 'team members',
  columnNames: [],
  relatedColumnNames: [],
  columnMetadata: {},
};

const database = {
  databaseName: 'app',
  tableIds: ['audit.logs', table.tableId],
  tables: { [table.tableId]: table },
};

vi.mock('./queries.js', () => ({
  useDatabase: () => ({ data: database }),
}));

vi.mock('zustand', { spy: true });

function renderApp() {
  vi.stubGlobal('document', { querySelector: () => null });
  return renderToStaticMarkup(
    createElement(MemoryRouter, null, createElement(App)),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

test('the sidebar keeps table order and uses the id for missing settings', () => {
  const html = renderApp();
  const links = Array.from(
    html.matchAll(/<a [^>]*href="(\/[^"]+)"[^>]*>(.*?)<\/a>/g),
    ([, href, content]) => [href, content.replaceAll(/<[^>]+>/g, '')],
  );

  expect(links).toEqual([
    ['/audit.logs', 'audit.logs'],
    ['/public.team%20members', 'team members'],
  ]);
});

test('the sidebar tracks display names and ignores searches', () => {
  vi.stubGlobal('window', {
    localStorage: { getItem: () => null, setItem: vi.fn() },
  });
  renderApp();

  // Read the same snapshot React checks on each store update.
  const [store, select] = vi.mocked(useStore<Store, unknown>).mock.calls[0];
  const before = select(store.getState());

  store.getState().setConfig(table.tableId, { search: 'alice' });

  expect(select(store.getState())).toBe(before);

  store.getState().setConfig(table.tableId, { displayName: 'Members' });

  expect(select(store.getState())).toEqual(['audit.logs', 'Members']);
});

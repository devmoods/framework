import { type Database } from './queries.js';
import { createTableConfigStore } from './state.js';

import { type TableDefinition } from '../types.js';

// It reads the CSRF token from the document when it is imported.
vi.mock('./api.client.js', () => ({}));

const text = { displayType: 'string', isArray: false };

function createTable(tableName: string, primaryKey: string | null) {
  return {
    tableId: `public.${tableName}`,
    schemaName: 'public',
    tableName,
    primaryKey,
    columnNames: ['id', 'name'],
    relatedColumnNames: [],
    columnMetadata: { id: text, name: text },
  } as unknown as TableDefinition;
}

const database = {
  databaseName: 'app',
  tables: {
    'public.users': createTable('users', 'id'),
    'public.teams': createTable('teams', 'id'),
    'public.logs': createTable('logs', null),
  },
} as unknown as Database;

function setup(stored?: object) {
  const items = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => items.set(key, value),
    removeItem: (key: string) => items.delete(key),
  };

  if (stored) {
    items.set('tableConfig:app', JSON.stringify(stored));
  }
  vi.stubGlobal('window', { localStorage });
  vi.stubGlobal('localStorage', localStorage);
}

function readLabels() {
  const { config } = createTableConfigStore(database).getState();
  return Object.fromEntries(
    Object.entries(config).map(([id, { recordLabel }]) => [id, recordLabel]),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

test('the label of a table is its name column', () => {
  setup();

  expect(readLabels()).toEqual({
    'public.users': '{{ name }}',
    'public.teams': '{{ name }}',
    'public.logs': '{{ name }}',
  });
});

test('a new search keeps the same column settings', () => {
  setup();
  const store = createTableConfigStore(database);
  const { columns } = store.getState().config['public.users'];

  store.getState().setConfig('public.users', { search: 'alice', page: 1 });
  const updated = store.getState().config['public.users'];

  expect(updated.search).toBe('alice');
  expect(updated.columns).toBe(columns);
});

test('a schema refresh adds and removes columns and keeps saved settings', () => {
  setup();
  const store = createTableConfigStore(database);
  const id = 'public.users';
  store.getState().setConfig(id, { displayName: 'Guests' });
  const users = { ...database.tables[id], columnNames: ['id', 'email'] };
  const updated = { ...database, tables: { ...database.tables, [id]: users } };

  store.getState().syncDatabase(updated);

  const config = store.getState().config[id];

  expect(Object.keys(config.columns)).toEqual(['id', 'email']);
  expect(config.displayName).toBe('Guests');

  store.getState().syncDatabase(database);

  expect(Object.keys(store.getState().config[id].columns)).toEqual([
    'id',
    'name',
  ]);
});

test('the first sync saves the settings without replacing them', () => {
  setup();
  const store = createTableConfigStore(database);
  const initial = store.getState().config;

  store.getState().syncDatabase(database);

  expect(store.getState().config).toBe(initial);
  expect(localStorage.getItem('tableConfig:app')).not.toBeNull();
});

test('a new row count keeps the settings after a schema refresh', () => {
  setup();
  const store = createTableConfigStore(database);
  const updated = { ...database, tables: { ...database.tables } };
  store.getState().syncDatabase(updated);
  store.getState().setConfig('public.users', { search: 'alice' });
  const settings = store.getState().config;

  store
    .getState()
    .syncDatabase({ ...updated, rowCounts: { 'public.users': 9 } });

  expect(store.getState().config).toBe(settings);
});

test('old default labels are replaced once, and labels of the user are kept', () => {
  const config = {
    'public.users': { recordLabel: '{{ id }}', columns: {}, limit: 50 },
    'public.teams': { recordLabel: 'Team {{ id }}', columns: {} },
    'public.logs': { recordLabel: 'logs', columns: {} },
  };
  setup({ version: 0, state: { config } });

  const store = createTableConfigStore(database);

  expect(store.getState().config['public.users'].limit).toEqual(50);
  expect(readLabels()).toEqual({
    'public.users': '{{ name }}',
    'public.teams': 'Team {{ id }}',
    'public.logs': '{{ name }}',
  });

  store.getState().setConfig('public.users', { recordLabel: '{{ id }}' });

  expect(readLabels()['public.users']).toEqual('{{ id }}');
});

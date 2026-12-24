import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';

import { type Database, useRowReferences } from './queries.js';
import { RowReferences } from './RowReferences.js';
import { StoreProvider } from './state.js';

import { type RowReference, type TableDefinition } from '../types.js';

const createTable = (tableName: string, belongsToTableIds: string[] = []) =>
  ({
    tableId: `public.${tableName}`,
    schemaName: 'public',
    tableName,
    primaryKey: 'id',
    belongsTo: belongsToTableIds.map((belongsToTableId) => ({
      belongsToTableId,
    })),
    columnNames: ['id'],
    relatedColumnNames: [],
    columnMetadata: {},
  }) as unknown as TableDefinition;

const users = createTable('users');
const bookings = createTable('bookings', ['public.users']);

const database = {
  databaseName: 'app',
  tables: { 'public.users': users, 'public.bookings': bookings },
} as unknown as Database;

vi.mock('./queries.js', () => ({
  useDatabase: () => ({ data: database }),
  useRowReferences: vi.fn<typeof useRowReferences>(),
}));

const reference: RowReference = {
  tableId: 'public.bookings',
  column: 'user_id',
  value: 'a&b',
  onDelete: 'delete',
  rows: { count: 30, isLimited: false },
};

function render(
  result: { data?: RowReference[]; isError?: boolean },
  table = users,
) {
  vi.mocked(useRowReferences).mockReturnValue(
    result as ReturnType<typeof useRowReferences>,
  );

  return renderToStaticMarkup(
    createElement(
      MemoryRouter,
      null,
      createElement(StoreProvider, {
        database,
        // oxlint-disable-next-line react/no-children-prop -- no JSX in .spec.ts
        children: createElement(RowReferences, { table, pk: '1' }),
      }),
    ),
  );
}

const getText = (html: string) => html.replaceAll(/<[^>]+>/g, '');

test('links to the filtered list, with the count and the delete rule', () => {
  const html = render({ data: [reference] });

  expect(html).toContain(
    'href="/public.bookings?column=user_id&amp;value=a%26b"',
  );
  expect(getText(html)).toContain(
    'bookings 30 rows in user_id, deleted with this row',
  );
});

test('shows a table that was not counted, and hides one with no rows', () => {
  const text = getText(
    render({
      data: [
        { ...reference, rows: null, onDelete: 'stop' },
        {
          ...reference,
          column: 'payer_id',
          rows: { count: 0, isLimited: false },
        },
      ],
    }),
  );

  expect(text).toContain('not counted in user_id, stop a delete of this row');
  expect(text).not.toContain('payer_id');
});

test('says when there are none, also when the page does not know the table', () => {
  expect(getText(render({ data: [] }))).toContain('None');
  expect(
    getText(render({ data: [{ ...reference, tableId: 'public.new' }] })),
  ).toContain('None');
});

test('says when it loads and when it fails', () => {
  expect(getText(render({}))).toContain('Loading…');
  expect(getText(render({ isError: true }))).toContain('Could not read them.');
});

test('shows nothing for a table that no table points to', () => {
  expect(render({ data: [] }, bookings)).toEqual('');
});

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
  result: Partial<
    Pick<
      ReturnType<typeof useRowReferences>,
      'data' | 'errorUpdateCount' | 'isFetching'
    >
  >,
  table = users,
) {
  vi.mocked(useRowReferences).mockReturnValue({
    errorUpdateCount: 0,
    isFetching: false,
    ...result,
  } as ReturnType<typeof useRowReferences>);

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

  expect(html).toContain('href="/public.bookings?filter=user_id%3Ais%3Aa%26b"');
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

test('says when it loads', () => {
  expect(getText(render({ isFetching: true }))).toContain('Loading…');
});

test('has a button to try again when it fails, also while it tries', () => {
  const failed = render({ errorUpdateCount: 1 });

  expect(getText(failed)).toContain('Could not read them');
  expect(getText(failed)).toContain('Try again');
  expect(failed).not.toContain('data-state="pending"');

  const trying = render({ errorUpdateCount: 1, isFetching: true });

  expect(getText(trying)).toContain('Try again');
  expect(getText(trying)).not.toContain('Loading…');
  expect(trying).toContain('data-state="pending"');
});

test('keeps the list when a later request fails', () => {
  const text = getText(render({ data: [reference], errorUpdateCount: 1 }));

  expect(text).toContain('bookings 30 rows');
  expect(text).not.toContain('Try again');
});

test('shows nothing for a table that no table points to', () => {
  expect(render({ data: [] }, bookings)).toEqual('');
});

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';

import { Root } from './Root.js';
import { AddFilterForm, RowFilters } from './RowFilters.js';

import { type TableDefinition } from '../types.js';

vi.mock('./queries.js', () => ({
  useCheckFilters: () => async () => {},
}));

const table = {
  tableId: 'public.bookings',
  columnNames: ['id', 'note'],
  columnMetadata: {
    id: { dbType: 'integer', displayType: 'number', foreignKeys: [] },
    note: { dbType: 'text', displayType: 'string', foreignKeys: [] },
  },
  schema: { type: 'object', properties: {}, required: [] },
} as unknown as TableDefinition;

const getText = (html: string) => html.replaceAll(/<[^>]+>/g, '');

test('shows each filter, with a button that removes it', () => {
  const html = renderToStaticMarkup(
    createElement(
      MemoryRouter,
      null,
      createElement(RowFilters, {
        table,
        filters: ['id:gte:5', 'note:is:', 'note:not-null', 'nonsense'],
        search: '',
      }),
    ),
  );
  const items = Array.from(html.matchAll(/<li>(.*?)<\/li>/g), ([, item]) =>
    getText(item),
  );

  expect(items).toEqual([
    'id is at least 5Remove',
    'note is &#x27;&#x27;Remove',
    'note is not NULL Remove',
    'nonsenseRemove',
  ]);
  expect(html).toContain('aria-label="Remove filter id:gte:5"');
});

test('the form starts with the first column and its operators', () => {
  const form = createElement(AddFilterForm, {
    table,
    filters: [],
    search: '',
    onAdd: () => {},
  });
  const text = getText(
    renderToStaticMarkup(
      // oxlint-disable-next-line react/no-children-prop -- no JSX in .spec.ts
      createElement(Root, { children: form }),
    ),
  );

  expect(text).toContain('idnote');
  expect(text).toContain('isis notis less than');
  expect(text).toContain('Value');
  expect(text).not.toContain('NULL');
});

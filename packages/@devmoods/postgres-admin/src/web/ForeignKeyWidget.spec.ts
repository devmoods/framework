import { Form, type FormBaseSchema } from '@devmoods/forms';
import { type CommandPaletteItem } from '@devmoods/ui';
import { type ComponentProps, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { ForeignKeyWidget } from './ForeignKeyWidget.js';
import { FormRenderer } from './FormRenderer.js';
import { type Database, useForeignKeyOptions } from './queries.js';
import { Root } from './Root.js';
import { StoreProvider } from './state.js';

import { type TableDefinition, type UnknownTableRow } from '../types.js';

const database = {
  databaseName: 'app',
  tables: {
    'public.users': {
      tableId: 'public.users',
      schemaName: 'public',
      tableName: 'users',
      primaryKey: 'id',
      columnNames: ['id', 'name', 'password'],
      relatedColumnNames: [],
      columnMetadata: { name: { displayType: 'string', isArray: false } },
    } as unknown as TableDefinition,
  },
} as unknown as Database;

vi.mock('./queries.js', () => ({
  useDatabase: () => ({ data: database }),
  useForeignKeyOptions: vi.fn<typeof useForeignKeyOptions>(),
}));

const palette = vi.hoisted(() => ({ items: [] as CommandPaletteItem[] }));

vi.mock('@devmoods/ui', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  CommandPalette: ({ items }: { items: CommandPaletteItem[] }) => {
    palette.items = items;
    return null;
  },
}));

function renderField(
  value: unknown,
  rows: UnknownTableRow[],
  nullable = false,
) {
  vi.mocked(useForeignKeyOptions).mockReturnValue({
    data: rows,
  } as ReturnType<typeof useForeignKeyOptions>);

  const form = createElement(Form<FormBaseSchema>, {
    schema: {
      type: 'object',
      properties: {
        user_id: {
          type: 'number',
          title: 'user_id',
          'x-form': {
            widget: 'ForeignKeyWidget',
            widgetProps: {
              foreignTable: 'public.users',
              foreignColumn: 'id',
              nullable,
            },
          },
        },
      },
    } as FormBaseSchema,
    initialValues: { user_id: value } as never,
    onSubmit: () => {},
    component: FormRenderer,
  });
  const html = renderToStaticMarkup(
    // oxlint-disable-next-line react/no-children-prop -- no JSX in .spec.ts
    createElement(Root, {
      // oxlint-disable-next-line react/no-children-prop
      children: createElement(StoreProvider, { database, children: form }),
    }),
  );

  return /foreign-key-field.*?<span>([^<]*)</.exec(html)?.[1];
}

test('the field shows the label of its row, which it gets by the key', () => {
  expect(renderField(1100, [{ id: 1100, name: 'Ada' }])).toEqual('Ada');
  expect(useForeignKeyOptions).toHaveBeenCalledWith(
    'public.users',
    'id',
    ['name'],
    { value: '1100' },
    { enabled: true },
  );
});

test('the field shows the key when the row has no name or is not found', () => {
  expect(renderField(7, [{ id: 7, name: null }])).toEqual('7');
  expect(renderField(7, [])).toEqual('7');
});

test('an empty field gets no row', () => {
  expect(renderField(null, [], true)).toEqual('NULL');
  expect(renderField(undefined, [])).toEqual('Select…');
  expect(useForeignKeyOptions).toHaveBeenLastCalledWith(
    'public.users',
    'id',
    ['name'],
    { search: '' },
    { enabled: false },
  );
});

test.each([
  { type: 'number', key: 7, value: 7 },
  // pg gives a bigint as text, also when the foreign key is an integer.
  { type: 'number', key: '7', value: 7 },
  { type: 'string', key: '9007199254740993', value: '9007199254740993' },
])(
  'picking the key $key in a $type field gives $value',
  ({ type, key, value }) => {
    vi.mocked(useForeignKeyOptions).mockReturnValue({
      data: [{ id: key, name: 'Ada' }],
    } as ReturnType<typeof useForeignKeyOptions>);

    const onChange = vi.fn();
    const props = {
      id: 'user_id',
      name: 'user_id',
      path: 'user_id',
      value: null,
      onChange,
      schema: {
        type,
        title: 'user_id',
        'x-form': {
          widgetProps: {
            foreignTable: 'public.users',
            foreignColumn: 'id',
            nullable: true,
          },
        },
      },
    } as unknown as ComponentProps<typeof ForeignKeyWidget>;
    const widget = createElement(ForeignKeyWidget, props);

    renderToStaticMarkup(
      // oxlint-disable-next-line react/no-children-prop
      createElement(StoreProvider, { database, children: widget }),
    );

    expect(palette.items.map((item) => item.label)).toEqual(['NULL', 'Ada']);

    palette.items[1].onSelect?.();

    expect(onChange).toHaveBeenLastCalledWith({
      target: { name: 'user_id', value },
    });

    palette.items[0].onSelect?.();

    expect(onChange).toHaveBeenLastCalledWith({
      target: { name: 'user_id', value: null },
    });
  },
);

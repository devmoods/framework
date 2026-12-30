import { Form, type FormBaseSchema } from '@devmoods/forms';
import {
  type Picker,
  type PickerLoadOptions,
  type PickerSingleProps,
} from '@devmoods/ui';
import { type ComponentProps, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { ForeignKeyWidget } from './ForeignKeyWidget.js';
import { FormRenderer } from './FormRenderer.js';
import { FormProvider } from './Forms.js';
import {
  type Database,
  searchForeignKeyRows,
  useForeignKeyRow,
} from './queries.js';
import { StoreProvider } from './state.js';

import {
  SUGGESTION_LIMIT,
  type TableDefinition,
  type UnknownTableRow,
} from '../types.js';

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
  useForeignKeyRow: vi.fn<typeof useForeignKeyRow>(),
  searchForeignKeyRows: vi.fn<typeof searchForeignKeyRows>(),
}));

const picker = vi.hoisted(() => ({ props: {} as PickerSingleProps }));

vi.mock('@devmoods/ui', async (importOriginal) => {
  const original = await importOriginal<{ Picker: typeof Picker }>();

  return {
    ...original,
    Picker: (props: PickerSingleProps) => {
      picker.props = props;
      return createElement(original.Picker, props);
    },
  };
});

function mockRow(row: UnknownTableRow | null) {
  vi.mocked(useForeignKeyRow).mockReturnValue({
    data: row,
  } as ReturnType<typeof useForeignKeyRow>);
}

function renderField(
  value: unknown,
  row: UnknownTableRow | null,
  nullable = false,
) {
  mockRow(row);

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
    createElement(FormProvider, {
      // oxlint-disable-next-line react/no-children-prop
      children: createElement(StoreProvider, { database, children: form }),
    }),
  );

  return /<button[^>]*role="combobox"[^>]*>(.*?)<\/button>/s
    .exec(html)?.[1]
    .replace(/<[^>]*>/g, '');
}

function renderWidget(type: string) {
  mockRow(null);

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

  return onChange;
}

function search(text: string, rows: UnknownTableRow[]) {
  vi.mocked(searchForeignKeyRows).mockResolvedValue(rows);
  const { signal } = new AbortController();

  return {
    signal,
    options: (picker.props.options as PickerLoadOptions)(text, signal),
  };
}

test('the field shows the label of its row, which it gets by the key', () => {
  expect(renderField(1100, { id: 1100, name: 'Ada' })).toEqual('Ada');
  expect(useForeignKeyRow).toHaveBeenCalledWith(
    'public.users',
    'id',
    ['name'],
    '1100',
  );
});

test('the field shows the key when the row has no name or is not found', () => {
  expect(renderField(7, { id: 7, name: null })).toEqual('7');
  expect(renderField(7, null)).toEqual('7');
});

test('an empty field says if it is NULL, and only a nullable one can be cleared', () => {
  expect(renderField(null, null, true)).toEqual('NULL');
  expect(picker.props.clearable).toBe(true);

  expect(renderField(undefined, null)).toEqual('Select…');
  expect(picker.props.clearable).toBe(false);
});

test('the search gives the label and the key of the rows', async () => {
  renderWidget('number');

  const { options, signal } = search('ad', [
    { id: 1, name: 'Ada' },
    { id: 2, name: null },
  ]);

  expect(await options).toEqual([
    { value: '1', label: 'Ada', description: '1' },
    { value: '2', label: '2', description: undefined },
  ]);
  expect(searchForeignKeyRows).toHaveBeenLastCalledWith(
    'public.users',
    'id',
    ['name'],
    'ad',
    signal,
  );
});

test('a search with no rows gives no options', async () => {
  renderWidget('string');

  expect(await search('x', []).options).toEqual([]);
});

test('a row with an empty key can not be picked, as that would save NULL', async () => {
  renderWidget('string');

  const { options } = search('', [
    { id: '', name: 'Nobody' },
    { id: 'a', name: 'Ada' },
  ]);

  expect(await options).toEqual([
    { value: 'a', label: 'Ada', description: 'a' },
  ]);
});

test('the list says when there can be more rows', async () => {
  renderWidget('number');
  const rows = Array.from({ length: SUGGESTION_LIMIT }, (_, id) => ({ id }));

  const all = await search('', rows).options;
  const fewer = await search('', rows.slice(1)).options;

  expect(all).toHaveLength(SUGGESTION_LIMIT);
  expect(new Set(all.map((option) => option.group))).toEqual(
    new Set(['The first 50 rows. Write more to find others.']),
  );
  expect(fewer.every((option) => option.group === undefined)).toBe(true);
});

test('a failed search is passed on to the picker, which shows it', async () => {
  renderWidget('number');
  vi.mocked(searchForeignKeyRows).mockRejectedValue(new Error('offline'));
  const load = picker.props.options as PickerLoadOptions;

  await expect(load('ad', new AbortController().signal)).rejects.toThrow(
    'offline',
  );
});

test.each([
  { type: 'number', key: '7', value: 7 },
  { type: 'integer', key: '7', value: 7 },
  { type: 'string', key: '9007199254740993', value: '9007199254740993' },
])(
  'picking the key $key in a $type field gives $value',
  ({ type, key, value }) => {
    const onChange = renderWidget(type);

    picker.props.onChange?.(key);

    expect(onChange).toHaveBeenLastCalledWith({
      target: { name: 'user_id', value },
    });

    picker.props.onChange?.(null);

    expect(onChange).toHaveBeenLastCalledWith({
      target: { name: 'user_id', value: null },
    });
  },
);

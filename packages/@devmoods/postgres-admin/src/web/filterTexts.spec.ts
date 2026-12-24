import {
  describeRowFilter,
  getOperators,
  getOperatorText,
  getValueSchema,
} from './filterTexts.js';

import { type TableDefinition } from '../types.js';

const column = (dbType: string, displayType = 'string', other = {}) => ({
  dbType,
  displayType,
  isArray: false,
  nullable: false,
  foreignKeys: [],
  ...other,
});

const table = {
  columnMetadata: {
    id: column('integer', 'number'),
    user_id: column('uuid', 'string', {
      nullable: true,
      foreignKeys: [{ tableId: 'public.users' }],
    }),
    status: column('text'),
    paid: column('boolean', 'boolean'),
    day: column('date', 'date'),
    created_at: column('timestamp with time zone', 'datetime'),
    starts_at: column('timestamp without time zone', 'datetime'),
    data: column('jsonb', 'json'),
  },
  schema: {
    type: 'object',
    required: [],
    properties: {
      id: { type: 'number' },
      user_id: {
        type: 'string',
        title: 'user_id',
        default: 'x',
        'x-form': {
          widget: 'ForeignKeyWidget',
          widgetProps: { foreignTable: 'public.users', nullable: true },
        },
      },
      status: {
        type: 'string',
        enum: ['open', 'closed'],
        'x-form': { widget: 'ChoiceWidget', widgetProps: { nullable: false } },
      },
      paid: { type: 'boolean' },
      day: { type: 'string', 'x-form': { widget: 'DateColumnWidget' } },
      data: { type: 'string', 'x-form': { widget: 'JsonWidget' } },
    },
  },
} as unknown as TableDefinition;

test('only a column that can be NULL has the NULL operators', () => {
  expect(getOperators(table, 'user_id')).toEqual([
    'is',
    'not',
    'null',
    'not-null',
  ]);
  expect(getOperators(table, 'status')).toEqual(['is', 'not']);
});

test('a time is before or from, and a number less or more', () => {
  const getTexts = (name: string) =>
    getOperators(table, name).map((o) => getOperatorText(table, name, o));

  expect(getTexts('created_at')).toEqual(['is before', 'is from']);
  expect(getTexts('id')).toEqual([
    'is',
    'is not',
    'is less than',
    'is at most',
    'is more than',
    'is at least',
  ]);
});

test('a filter is shown with its parts', () => {
  expect(describeRowFilter(table, 'status:not:open')).toEqual({
    column: 'status',
    operator: 'is not',
    value: 'open',
  });
  expect(describeRowFilter(table, 'user_id:null')).toEqual({
    column: 'user_id',
    operator: 'is NULL',
    value: null,
  });
  // A column that the page does not know
  expect(describeRowFilter(table, 'new:is:1')).toMatchObject({ value: '1' });
  expect(describeRowFilter(table, 'nonsense')).toBeNull();
});

test('a timestamptz is shown in the time zone of the browser', () => {
  vi.stubEnv('TZ', 'Europe/Oslo');

  expect(
    describeRowFilter(table, 'created_at:gte:2026-06-30T22:00:00.000Z')?.value,
  ).toEqual('2026-07-01T00:00:00+02:00');
  expect(
    describeRowFilter(table, 'starts_at:lt:2026-07-01T00:00:00')?.value,
  ).toEqual('2026-07-01T00:00:00');

  vi.unstubAllEnvs();
});

test('the value has the field of the row form when it helps', () => {
  const getField = (name: string, operator: 'is' | 'contains' | 'gte') =>
    getValueSchema(table, name, operator).properties!.value as Record<
      string,
      unknown
    >;

  // Without NULL and the default, as those are for a row.
  expect(getField('user_id', 'is')).toEqual({
    type: 'string',
    enum: undefined,
    title: 'Value',
    'x-form': {
      widget: 'ForeignKeyWidget',
      widgetProps: { foreignTable: 'public.users', nullable: false },
    },
  });
  expect(getField('status', 'is')).toMatchObject({ enum: ['open', 'closed'] });
  expect(getField('paid', 'is')).toMatchObject({ enum: ['true', 'false'] });
  expect(getField('day', 'gte')).toMatchObject({
    'x-form': { widget: 'DateColumnWidget' },
  });
  expect(getField('data', 'contains')).toEqual({
    type: 'string',
    title: 'Value',
  });
  expect(getField('id', 'is')).toEqual({ type: 'string', title: 'Value' });
  // A generated column has no field in the row form.
  expect(getField('created_at', 'gte')).toEqual({
    type: 'string',
    title: 'Value',
  });
});

test('there is no field for the NULL operators', () => {
  expect(getValueSchema(table, 'user_id', 'null')).toEqual({
    type: 'object',
    properties: {},
  });
});

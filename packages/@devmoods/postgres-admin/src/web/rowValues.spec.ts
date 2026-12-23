import { expect, test } from 'vitest';

import {
  getFormSchema,
  hasInvalidChange,
  prepareRowValues,
} from './rowValues.js';

import { type TableColumnMetadata } from '../types.js';

const metadata = (
  overrides: Partial<TableColumnMetadata> = {},
): TableColumnMetadata => ({
  type: 'string',
  displayType: 'string',
  dbType: 'text',
  isArray: false,
  allowsEmptyText: true,
  hasDefault: false,
  isGenerated: false,
  isIdentity: false,
  nullable: false,
  foreignKeys: [],
  ...overrides,
});

const table = {
  columnMetadata: {
    name: metadata(),
    nickname: metadata({ nullable: true }),
    created_at: metadata({ hasDefault: true, allowsEmptyText: false }),
    check_in: metadata({ nullable: true, allowsEmptyText: false }),
    generated_value: metadata({ isGenerated: true }),
    identity_value: metadata({ isIdentity: true }),
    tags: metadata({ isArray: true, hasDefault: true }),
    links: metadata({ isArray: true }),
    days: metadata({ isArray: true, allowsEmptyText: false }),
  },
};

test('a new row leaves empty fields to the default or NULL', () => {
  const values = {
    name: '',
    nickname: '',
    created_at: '',
    check_in: '',
    generated_value: 'wrong',
    identity_value: 'wrong',
    tags: [],
    links: [],
    not_a_column: 'wrong',
  };

  expect(prepareRowValues(table, values, null)).toEqual({
    name: '',
    links: [],
  });
});

test('a new row gets the fields with a value', () => {
  const values = { name: 'Ada', check_in: '2027-01-01', tags: ['a'] };

  expect(prepareRowValues(table, values, null)).toEqual(values);
});

test('only changed fields of a row are saved', () => {
  const current = {
    name: 'Ada',
    nickname: null,
    created_at: '2027-01-01T00:00:00.123456+00:00',
    check_in: '2027-01-01',
    generated_value: 1,
    identity_value: 1,
    tags: null,
    links: ['a', 'b'],
  };
  // The form makes NULL an empty text or list.
  const untouched = {
    ...current,
    nickname: '',
    tags: [],
    links: ['a', 'b'],
  };

  expect(prepareRowValues(table, untouched, current)).toEqual({});
  expect(
    prepareRowValues(
      table,
      { ...untouched, name: 'Eva', links: ['b', 'a'] },
      current,
    ),
  ).toEqual({ name: 'Eva', links: ['b', 'a'] });
});

test('NULL in a list is no change, and stays NULL if it can not be text', () => {
  const current = { links: ['a', null], days: ['2027-01-01', null] };
  // The form makes NULL an empty text.
  const untouched = { links: ['a', ''], days: ['2027-01-01', ''] };

  expect(prepareRowValues(table, untouched, current)).toEqual({});
  expect(
    prepareRowValues(
      table,
      { links: ['b', ''], days: ['2027-01-02', ''] },
      current,
    ),
  ).toEqual({ links: ['b', ''], days: ['2027-01-02', null] });
  expect(prepareRowValues(table, { links: ['a'] }, current)).toEqual({
    links: ['a'],
  });
});

test('a field that was cleared is NULL, but text is empty', () => {
  const current = {
    name: 'Ada',
    nickname: 'A',
    check_in: '2027-01-01',
    links: ['a'],
  };

  expect(
    prepareRowValues(
      table,
      { name: '', nickname: '', check_in: '', links: [] },
      current,
    ),
  ).toEqual({ name: '', nickname: '', check_in: null, links: [] });
});

test('the schema for a row that exists has no defaults, and more required fields', () => {
  const schema = {
    type: 'object' as const,
    properties: {
      name: { type: 'string', default: 'Ada' },
      nickname: { type: 'string', default: 'A' },
      created_at: { type: 'string' },
      check_in: { type: 'string', default: '2027-01-01' },
      tags: { type: 'array' },
    },
    required: ['name'],
  };

  expect(getFormSchema({ ...table, schema }, true)).toBe(schema);
  expect(getFormSchema({ ...table, schema }, false)).toEqual({
    type: 'object',
    properties: {
      name: { type: 'string' },
      nickname: { type: 'string' },
      created_at: { type: 'string' },
      check_in: { type: 'string' },
      tags: { type: 'array' },
    },
    required: ['name', 'created_at'],
  });
});

test('only errors in changed fields stop a save', () => {
  const errors = { _all: [], name: ['errors.required'], nickname: [] };

  expect(hasInvalidChange({ nickname: 'A' }, errors)).toEqual(false);
  expect(hasInvalidChange({ nickname: 'A', name: '' }, errors)).toEqual(true);
});

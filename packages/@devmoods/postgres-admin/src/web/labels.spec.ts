import {
  formatDateTime,
  formatLimitedCount,
  formatRecordLabel,
  formatRowCount,
  getDefaultRecordLabel,
  getLabelColumns,
  getPagedTotal,
} from './labels.js';

import { type TableColumnMetadata } from '../types.js';

test('formatRecordLabel formats multiple and non-word column names', () => {
  expect(
    formatRecordLabel('{{ first-name }} <{{ email }}>', {
      'first-name': 'Ada',
      email: 'ada@example.com',
    }),
  ).toEqual('Ada <ada@example.com>');
});

test('formatRecordLabel preserves unknown placeholders and clears nulls', () => {
  expect(
    formatRecordLabel('{{ name }} / {{ missing }} / {{ optional }}', {
      name: 'Ada',
      optional: null,
    }),
  ).toEqual('Ada / {{ missing }} / ');
});

test('formatRowCount marks estimates', () => {
  expect(formatRowCount(1)).toEqual('1 row');
  expect(formatRowCount(0)).toEqual('0 rows');
  expect(formatRowCount(12)).toEqual('12 rows');
  expect(formatRowCount(120000, true)).toEqual('~120000 rows');
});

test('formatDateTime uses the zone of the browser only for times with a zone', () => {
  vi.stubEnv('TZ', 'Europe/Oslo');
  try {
    expect(formatDateTime('2027-01-01T00:00:00.123456+00:00')).toEqual(
      '2027-01-01T01:00:00+01:00',
    );
    expect(formatDateTime('2027-01-01T00:00:00Z')).toEqual(
      '2027-01-01T01:00:00+01:00',
    );

    for (const value of [
      '2027-01-01T00:00:00.123456',
      '2027-01-01',
      'infinity',
      '0044-03-15T00:00:00+00:43 BC',
      '10000-01-01T00:00:00+00:00',
    ]) {
      expect(formatDateTime(value)).toEqual(value);
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

test('getDefaultRecordLabel uses a text column with a known name, else the key', () => {
  const label = (
    columns: Record<string, Partial<TableColumnMetadata>>,
    primaryKey: string | null = 'id',
  ) =>
    getDefaultRecordLabel({
      primaryKey,
      columnMetadata: columns as Record<string, TableColumnMetadata>,
    });
  const text = { displayType: 'string', isArray: false };

  expect(label({ id: text, email: text, name: text })).toEqual('{{ name }}');
  expect(label({ id: text, email: text })).toEqual('{{ email }}');
  expect(
    label({
      name: { displayType: 'json', isArray: false },
      title: { displayType: 'string', isArray: true },
      slug: text,
    }),
  ).toEqual('{{ slug }}');
  expect(label({ id: text })).toEqual('{{ id }}');
  expect(label({ locale: text }, null)).toEqual('');
});

test('getLabelColumns gives the columns of the table in the label', () => {
  expect(
    getLabelColumns('{{last}}, {{ first }} {{ org__name }} {{ last }} id', {
      columnNames: ['id', 'first', 'last'],
    }),
  ).toEqual(['first', 'last']);
  expect(getLabelColumns('', { columnNames: ['id'] })).toEqual([]);
});

test('a limited count is shown with a +', () => {
  expect(formatLimitedCount({ count: 1, isLimited: false })).toEqual('1 row');
  expect(formatLimitedCount({ count: 100, isLimited: true })).toEqual(
    '100+ rows',
  );
});

test('getPagedTotal has one more page past a limited count', () => {
  const total = (page: number, isLimited: boolean) =>
    getPagedTotal({ count: 100, isLimited }, { page, limit: 10 });

  expect(total(10, false)).toEqual(100);
  expect(total(3, true)).toEqual(100);
  expect(total(10, true)).toEqual(101);
  expect(total(11, true)).toEqual(111);
});

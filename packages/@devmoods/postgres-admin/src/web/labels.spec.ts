import { formatRecordLabel, formatRowCount } from './labels.js';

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

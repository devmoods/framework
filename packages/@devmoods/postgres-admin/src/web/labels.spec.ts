import { formatRecordLabel } from './labels.js';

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

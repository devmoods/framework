import { formatRowFilter, parseRowFilter } from './rowFilters.js';

test.each([
  ['user_id:is:a&b', { column: 'user_id', operator: 'is', value: 'a&b' }],
  // An empty text can be a value.
  ['code:is:', { column: 'code', operator: 'is', value: '' }],
  ['a:b:not:c', { column: 'a:b', operator: 'not', value: 'c' }],
  ['note:is:x:is:y', { column: 'note', operator: 'is', value: 'x:is:y' }],
  ['note:is:a\nb', { column: 'note', operator: 'is', value: 'a\nb' }],
  ['ended_at:null', { column: 'ended_at', operator: 'null', value: null }],
  [
    'ended_at:not-null',
    { column: 'ended_at', operator: 'not-null', value: null },
  ],
] as const)('%j is a filter', (text, filter) => {
  expect(parseRowFilter(text)).toEqual(filter);
  expect(formatRowFilter(filter)).toEqual(text);
});

test.each(['', 'a', 'a:is', ':is:b', 'a:like:b', 'a:null:b', 'a:not-null:'])(
  '%j is no filter',
  (text) => {
    expect(parseRowFilter(text)).toBeNull();
  },
);

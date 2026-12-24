import { parseRowFilter } from './rowFilter.js';

test('a filter needs both the column and the value', () => {
  const parse = (query: string) => parseRowFilter(new URLSearchParams(query));

  expect(parse('column=user_id&value=a%26b')).toEqual({
    column: 'user_id',
    value: 'a&b',
  });
  // An empty text can be a key.
  expect(parse('column=code&value=')).toEqual({ column: 'code', value: '' });
  expect(parse('column=user_id')).toBeNull();
  expect(parse('value=1')).toBeNull();
});

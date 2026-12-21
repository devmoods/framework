import { expect, test } from 'vitest';

import { counter, parseOrderBy } from '../utils.js';

test('parseOrderBy', () => {
  expect(parseOrderBy('name')).toEqual({ direction: 'ASC', column: 'name' });
  expect(parseOrderBy('-name')).toEqual({ direction: 'DESC', column: 'name' });
});

test('counter', () => {
  const aliasCounter = counter();

  expect(aliasCounter.get('foo')).toEqual(1);
  expect(aliasCounter.get('foo')).toEqual(2);
  expect(aliasCounter.get('bar')).toEqual(1);
});

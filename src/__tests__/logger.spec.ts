import { expect, test } from 'vitest';

import { createLogger, getLogger, getLoggers } from '../logger.js';

test('createLogger', () => {
  createLogger({ name: 'foo' });
  createLogger({ name: 'bar' });

  expect(Array.from(getLoggers().keys())).toEqual(['foo', 'bar']);
  expect(() => createLogger({ name: 'foo' })).toThrow();
});

test('getLogger', () => {
  getLogger('test');
  getLogger('foo');
});

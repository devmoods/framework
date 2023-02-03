import { expect, test } from 'vitest';

import { DoesNotExistError, MultipleRowsReturnedError } from '../postgres.js';

test('DoesNotExistError', () => {
  const error = new DoesNotExistError('Hello World');
  expect(error.message).toEqual('Hello World');
  expect(error.name).toEqual('DoesNotExistError');
});

test('MultipleRowsReturnedError', () => {
  const error = new MultipleRowsReturnedError('Hello World');
  expect(error.message).toEqual('Hello World');
  expect(error.name).toEqual('MultipleRowsReturnedError');
});

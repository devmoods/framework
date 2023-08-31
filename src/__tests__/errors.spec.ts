import express from 'express';
import request from 'supertest';
import { expect, test, vi } from 'vitest';

import { errorHandler } from '../errors.js';
import { route } from '../middleware.js';
import {
  DoesNotExistError,
  IntegrityError,
  MultipleRowsReturnedError,
} from '../postgres.js';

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

test.each([
  [new IntegrityError('Duplicate'), 409, 'Conflict', 'Duplicate'],
  [new Error('Message'), 500, 'Internal Server Error', ''],
])('convertToAPIError', async (error, status, title, detail) => {
  const onError = vi.fn();

  const app = express();
  app.use(
    route(() => {
      throw error;
    }),
  );
  app.use(errorHandler({ onError }));
  const response = await request(app).get('/').send();

  expect(response.status).toEqual(status);
  expect(response.body).toEqual({
    detail,
    status,
    title,
    type: expect.any(String),
  });

  expect(onError).toHaveBeenCalledWith(error);
});

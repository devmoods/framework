import {
  DoesNotExistError,
  IntegrityError,
  MultipleRowsReturnedError,
} from '@devmoods/postgres';
import express from 'express';

import {
  ApiError,
  Forbidden,
  errorHandler,
  makeError,
  mapToProblem,
} from '../errors.js';
import { route } from '../middleware.js';
import { createTestClient } from '../vitest/index.js';

test('makeError()', () => {
  const error = makeError(418);
  expect(error).toBeInstanceOf(ApiError);
  expect(error.status).toEqual(418);
  expect(error.message).toEqual("I'm a Teapot");
});

test('mapToProblem()', () => {
  expect(mapToProblem(new ApiError())).toEqual({
    status: 500,
    title: 'Internal Server Error',
    type: '/api/problems/internal-server-error',
    detail: '',
  });

  expect(mapToProblem(new ApiError('Test'))).toEqual({
    status: 500,
    title: 'Internal Server Error',
    type: '/api/problems/internal-server-error',
    detail: 'Test',
  });

  expect(mapToProblem(Forbidden('Test'))).toEqual({
    status: 403,
    title: 'Forbidden',
    type: '/api/problems/forbidden',
    detail: 'Test',
  });
});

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
  [new DoesNotExistError('User not found'), 404, 'Not Found', 'User not found'],
  [new Error('Message'), 500, 'Internal Server Error', ''],
  [Forbidden('Message'), 403, 'Forbidden', 'Message'],
])('convertToAPIError', async (error, status, title, detail) => {
  const onError = vi.fn();

  const app = express();

  app.use(
    route(() => {
      throw error;
    }),
  );
  app.use(errorHandler({ onError }));
  const client = await createTestClient(app);
  const response = await client.get('/');

  expect(response).toMatchResponse(status, {
    detail,
    status,
    title,
    type: expect.any(String),
  });

  expect(onError).toHaveBeenCalledWith(error);
});

test('errorHandler(onError=undefined)', async () => {
  const app = express();
  app.use(
    route(() => {
      throw new Error();
    }),
  );
  app.use(errorHandler());

  const client = await createTestClient(app);
  const response = await client.get('/');

  expect(response).toMatchResponse(500, {
    detail: '',
    status: 500,
    title: 'Internal Server Error',
    type: 'internal-error',
  });
});

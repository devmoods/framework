import { Type, type } from 'arktype';
import express from 'express';

import { errorHandler } from '../errors.js';
import { createExpressServer } from '../listen.js';
import { after, before, route } from '../middleware.js';
import {
  validateBody,
  validateParams,
  validateQuery,
  validateSchema,
  type ValidationSchema,
} from '../validate.js';

const schema: ValidationSchema = {
  type: 'object',
  properties: {
    name: {
      type: 'string',
    },
    email: {
      type: 'string',
      minLength: 3,
      pattern: '^(.+)@(.+)$',
    },
    specialNeeds: {
      type: 'boolean',
    },
  },
  if: {
    properties: {
      specialNeeds: {
        const: true,
      },
    },
  },
  then: {
    type: 'object',
    properties: {
      needs: {
        type: 'object',
        properties: {
          a: { type: 'string' },
          b: { type: 'boolean' },
          c: { type: 'integer' },
        },
        required: ['a', 'b', 'c'],
      },
    },
    required: ['needs'],
  },
  required: ['name', 'specialNeeds'],
};

test('validateSchema', () => {
  expect(
    validateSchema(
      {
        name: undefined,
        email: 'a',
        specialNeeds: true,
        needs: {
          a: null,
        },
      },
      schema,
    ).isValid,
  ).toEqual(false);
});

test('validateSchema simple', () => {
  expect(validateSchema(1, { type: 'number' })).toEqual({
    errors: null,
    isValid: true,
  });

  expect(validateSchema(1, { type: 'number', minimum: 2 })).toEqual({
    errors: {
      '/': [
        {
          args: { comparison: '>=', limit: 2 },
          message: 'errors.minimum',
        },
      ],
    },
    isValid: false,
  });
});

test('validate middlewares', async () => {
  const queryCapture = vi.fn();
  const paramsCapture = vi.fn();
  const bodyCapture = vi.fn();

  const app = express();
  app.use(before());

  const querySchema = type({
    limit: 'number<=10',
  });

  expect(querySchema instanceof Type).toEqual(true);

  app.post(
    '/:siteId/posts/:id',
    validateQuery(querySchema),
    validateParams({
      type: 'object',
      properties: {
        siteId: { type: 'number' },
        id: { type: 'string', minLength: 4 },
      },
    }),
    validateBody({
      type: 'object',
      properties: { title: { type: 'string' } },
      required: ['title'],
    }),
    route<{ title: string }, { limit: string | undefined }, {}>((req) => {
      queryCapture(req.query);
      paramsCapture(req.params);
      bodyCapture(req.body);
      return {};
    }),
  );
  app.use(after());
  app.use(errorHandler());
  const server = createExpressServer(app);
  await server.start();

  await expect(
    fetch(`http://localhost:${server.port}/1/posts/123?limit=11`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-type': 'application/json',
      },
      body: JSON.stringify({
        title: 'test',
      }),
    })
      .then((r) => r.json())
      .then((r) => r.status),
  ).resolves.toEqual(400);

  await expect(
    fetch(`http://localhost:${server.port}/1/posts/123?limit=5`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-type': 'application/json',
      },
      body: JSON.stringify({
        title: 'test',
      }),
    })
      .then((r) => r.json())
      .then((r) => r.status),
  ).resolves.toEqual(400);

  await expect(
    fetch(`http://localhost:${server.port}/1/posts/1234?limit=5`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-type': 'application/json',
      },
      body: JSON.stringify({
        title: 'test',
      }),
    }).then((r) => r.status),
  ).resolves.toEqual(200);

  expect(queryCapture).toHaveBeenCalledWith({ limit: 5 });
  expect(paramsCapture).toHaveBeenCalledWith({ siteId: 1, id: '1234' });
  expect(bodyCapture).toHaveBeenCalledWith({ title: 'test' });
});

import { expect, test } from 'vitest';

import express from 'express';
import {
  validateBody,
  validateParams,
  validateQuery,
  validateSchema,
  type ValidationSchema,
} from '../validate.js';
import { after, before, route } from '../middleware.js';
import { createExpressServer } from '../listen.js';
import { errorHandler } from '../errors.js';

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
  const app = express();
  app.use(before());
  app.post(
    '/:id',
    validateQuery({
      type: 'object',
      properties: { limit: { type: 'number', maximum: 10 } },
    }),
    validateParams({
      type: 'object',
      properties: { id: { type: 'string', minLength: 4 } },
    }),
    validateBody({
      type: 'object',
      properties: { title: { type: 'string' } },
      required: ['title'],
    }),
    route(() => {
      return {};
    }),
  );
  app.use(after());
  app.use(errorHandler({}));
  const server = createExpressServer(app);
  await server.start();

  await expect(
    fetch(`http://localhost:${server.port}/123?limit=11`, {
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
    fetch(`http://localhost:${server.port}/123?limit=5`, {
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
    fetch(`http://localhost:${server.port}/1234?limit=5`, {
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
});

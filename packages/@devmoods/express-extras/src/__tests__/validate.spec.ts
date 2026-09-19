import { Type, type } from 'arktype';
import express from 'express';

import { errorHandler } from '../errors.js';
import { after, before, route } from '../middleware.js';
import {
  jsonSchema,
  validateBody,
  validateParams,
  validateQuery,
  validateSchema,
  type ValidationSchema,
} from '../validate.js';
import { createTestClient } from '../vitest/index.js';

const schema = jsonSchema({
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
});

test('validateSchema', async () => {
  await expect(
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
    ),
  ).resolves.toMatchObject({ isValid: false });
});

test('validateSchema simple', async () => {
  await expect(
    validateSchema(1, jsonSchema({ type: 'number' })),
  ).resolves.toEqual({
    errors: null,
    isValid: true,
  });

  await expect(
    validateSchema(1, jsonSchema({ type: 'number', minimum: 2 })),
  ).resolves.toEqual({
    errors: {
      '/': ['minimum'],
    },
    isValid: false,
  });
});

test('validateSchema propagates schema implementation errors', async () => {
  const error = new Error('Validator failed');
  const brokenSchema = {
    '~standard': {
      version: 1 as const,
      vendor: 'broken-validator',
      validate: async () => {
        throw error;
      },
    },
  };

  await expect(validateSchema({}, brokenSchema)).rejects.toBe(error);
});

test('validate middlewares', async () => {
  const queryCapture = vi.fn();
  const paramsCapture = vi.fn();
  const bodyCapture = vi.fn();

  const app = express();
  app.use(before());

  const querySchema = type({
    limit: 'string.numeric<=10',
  });

  expect(querySchema instanceof Type).toEqual(true);

  app.post(
    '/:siteId/posts/:id',
    validateQuery(querySchema),
    validateParams({
      type: 'object',
      properties: {
        siteId: { type: 'string' },
        id: { type: 'string', minLength: 4 },
      },
    }),
    validateBody(
      jsonSchema({
        type: 'object',
        properties: { title: { type: 'string' } },
        required: ['title'],
      }),
    ),
    route<{ title: string }, { limit: string | undefined }, {}>((req) => {
      queryCapture(req.query);
      paramsCapture(req.params);
      bodyCapture(req.body);
      return {};
    }),
  );
  app.use(after());
  app.use(errorHandler());

  const client = await createTestClient(app);

  let response = await client.post('/1/posts/123?limit=11', {
    body: JSON.stringify({ title: 'test' }),
  });

  expect(response).toMatchResponse(
    400,
    expect.objectContaining({
      detail: 'Invalid Params',
    }),
  );

  response = await client.post('/1/posts/123?limit=5', {
    body: JSON.stringify({ title: 'test' }),
  });

  expect(response).toMatchResponse(
    400,
    expect.objectContaining({
      detail: 'Invalid Params',
    }),
  );

  response = await client.post('/1/posts/1234?limit=5', {
    body: JSON.stringify({ title: 'test' }),
  });

  expect(response).toMatchResponse(200, {});

  expect(queryCapture).toHaveBeenCalledWith({ limit: '5' });
  expect(paramsCapture).toHaveBeenCalledWith({ siteId: '1', id: '1234' });
  expect(bodyCapture).toHaveBeenCalledWith({ title: 'test' });
});

test.skip('test validation response', async () => {
  const user = type({
    name: 'string>=3',
    email: 'string.email',
  });

  const requestSchema = type({
    name: 'string>=3',
    description: 'string',
    user: user,
  });

  const asJsonSchema = requestSchema.toJsonSchema({ dialect: null });

  const a = await validateSchema({}, requestSchema);
  const b = await validateSchema(
    {},
    jsonSchema(asJsonSchema as ValidationSchema),
  );

  expect(a).toEqual(b);
});

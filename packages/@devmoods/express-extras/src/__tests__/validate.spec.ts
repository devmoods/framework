import { Type, type } from 'arktype';
import { z } from 'zod';

import { errorHandler } from '../errors.js';
import { after, before, route } from '../middleware.js';
import { createRouter } from '../router.js';
import { toOpenAPISpec } from '../routes.js';
import {
  jsonSchema,
  validateBody,
  validateParams,
  validateQuery,
  validateSchema,
  validateStandardSchema,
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
    value: 1,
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

  const app = createRouter();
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

  await expect(response).toMatchResponse(
    400,
    expect.objectContaining({
      detail: 'Invalid Params',
    }),
  );

  response = await client.post('/1/posts/123?limit=5', {
    body: JSON.stringify({ title: 'test' }),
  });

  await expect(response).toMatchResponse(
    400,
    expect.objectContaining({
      detail: 'Invalid Params',
    }),
  );

  response = await client.post('/1/posts/1234?limit=5', {
    body: JSON.stringify({ title: 'test' }),
  });

  await expect(response).toMatchResponse(200, {});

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

test('morph schemas do not crash route registration', async () => {
  const middleware = validateStandardSchema({
    query: type({ limit: 'string.integer.parse' }),
    params: type({ id: 'string.numeric.parse' }),
    body: type({ date: 'string.date.parse', title: 'string = "untitled"' }),
    response: type({ count: 'string' }).pipe((value) => value.count.length),
  });

  expect(middleware.metadata.querySchema).toMatchObject({
    type: 'object',
    properties: { limit: { type: 'string' } },
  });
  expect(middleware.metadata.paramsSchema).toMatchObject({
    type: 'object',
    properties: { id: { type: 'string' } },
  });
  expect(middleware.metadata.bodySchema).toMatchObject({
    type: 'object',
    properties: { date: { type: 'string' }, title: { type: 'string' } },
  });
  // Untyped pipe output can't be described, so it must not show the input.
  expect(middleware.metadata.responseSchema).not.toHaveProperty('properties');

  const app = createRouter();
  app.use(before());
  app.post(
    '/posts/:id',
    middleware,
    route(() => ({})),
  );
  app.use(after());
  app.use(errorHandler());

  const client = await createTestClient(app);

  let response = await client.post('/posts/1?limit=12', {
    body: JSON.stringify({ date: '2026-01-01' }),
  });
  await expect(response).toMatchResponse(200, {});

  response = await client.post('/posts/1?limit=abc', {
    body: JSON.stringify({ date: '2026-01-01' }),
  });
  expect(response.status).toBe(400);
});

test('ArkType narrows and defaults that JSON can not hold document their base type', () => {
  const middleware = validateStandardSchema({
    body: type({
      name: type('string').narrow((value) => value.length > 1),
      options: ['object', '=', () => new Map()],
    }),
  });

  expect(middleware.metadata.bodySchema).toMatchObject({
    type: 'object',
    properties: { name: { type: 'string' }, options: { type: 'object' } },
  });
  expect(middleware.metadata.bodySchema).not.toHaveProperty(
    'properties.options.default',
  );
});

test('schemas that cannot be converted to JSON Schema get empty metadata', () => {
  const brokenOutputSchema = {
    '~standard': {
      version: 1 as const,
      vendor: 'broken',
      validate: (value: unknown) => ({ value }),
      jsonSchema: {
        output: () => {
          throw new Error('cannot serialize output');
        },
      },
    },
  };
  const middleware = validateStandardSchema({
    query: type({ limit: 'bigint' }),
    response: brokenOutputSchema,
  });

  expect(middleware.metadata.querySchema).toEqual({});
  expect(middleware.metadata.responseSchema).toEqual({});
});

test('Standard JSON Schemas (Zod 4) document request, query, params and response', () => {
  const app = createRouter();
  app.post(
    '/api/posts/:id',
    {
      params: z.object({ id: z.string().regex(/^\d+$/) }),
      query: z.object({ limit: z.coerce.number().int().optional() }),
      request: z.object({
        title: z.string(),
        // Input and output differ: the body documents the input.
        tags: z.string().transform((value) => value.split(',')),
      }),
      response: z.object({ id: z.number(), tags: z.array(z.string()) }),
    },
    () => ({ id: 1, tags: [] }),
  );

  const operation = toOpenAPISpec(app).paths['/api/posts/{id}'].post;

  expect(operation.parameters).toEqual([
    {
      name: 'id',
      in: 'path',
      required: true,
      schema: { type: 'string', pattern: '^\\d+$' },
    },
    {
      name: 'limit',
      in: 'query',
      required: false,
      schema: {
        type: 'integer',
        minimum: Number.MIN_SAFE_INTEGER,
        maximum: Number.MAX_SAFE_INTEGER,
      },
    },
  ]);
  expect(
    operation.requestBody.content['application/json'].schema,
  ).toMatchObject({
    type: 'object',
    properties: { title: { type: 'string' }, tags: { type: 'string' } },
    required: ['title', 'tags'],
  });
  expect(
    operation.responses['200'].content['application/json'].schema,
  ).toMatchObject({
    type: 'object',
    properties: {
      id: { type: 'number' },
      tags: { type: 'array', items: { type: 'string' } },
    },
    required: ['id', 'tags'],
  });
});

test('Standard JSON Schema input that cannot be converted gives empty metadata', () => {
  const standard = {
    version: 1 as const,
    vendor: 'custom',
    validate: (value: unknown) => ({ value }),
  };
  const throwing = {
    '~standard': {
      ...standard,
      jsonSchema: {
        input: () => {
          throw new Error('cannot serialize input');
        },
        output: () => ({ type: 'string' as const }),
      },
    },
  };
  const outputOnly = {
    '~standard': {
      ...standard,
      jsonSchema: { output: () => ({ type: 'string' as const }) },
    },
  };

  expect(
    validateStandardSchema({ body: throwing, response: throwing }).metadata,
  ).toEqual({ bodySchema: {}, responseSchema: { type: 'string' } });
  expect(
    validateStandardSchema({
      query: outputOnly,
      params: { '~standard': standard },
      response: { '~standard': standard },
    }).metadata,
  ).toEqual({ querySchema: {}, paramsSchema: {}, responseSchema: {} });
});

test('response schemas document the output side of morphs', () => {
  expect(
    validateStandardSchema({
      response: type({ id: 'string.integer.parse' }),
    }).metadata.responseSchema,
  ).toMatchObject({
    type: 'object',
    properties: { id: { type: 'integer' } },
  });

  expect(
    validateStandardSchema({ response: type({ createdAt: 'Date' }) }).metadata
      .responseSchema,
  ).toMatchObject({
    type: 'object',
    properties: { createdAt: {} },
    required: ['createdAt'],
  });

  expect(
    validateStandardSchema({
      response: jsonSchema({ type: 'object', properties: {} }),
    }).metadata.responseSchema,
  ).toEqual({ type: 'object', properties: {} });
});

test('validateSchema formats Standard Schema PathSegment objects, empty paths, and __proto__ keys safely', async () => {
  const customSchema = {
    '~standard': {
      version: 1 as const,
      vendor: 'custom',
      validate: () => ({
        issues: [
          {
            path: [{ key: 'user' }, { key: 'email' }],
            message: 'invalid email',
          },
          { path: [{ key: 'user' }, { key: 'email' }], message: 'too short' },
          { path: ['items', 0], message: 'bad item' },
          { path: [], message: 'root error' },
          { path: undefined, message: 'missing path' },
          { path: '' as any, message: 'empty string path' },
          { path: [{ key: '__proto__' }], message: 'proto error' },
        ],
      }),
    },
  };

  const result = await validateSchema({}, customSchema);
  expect(result.isValid).toBe(false);
  if (!result.isValid) {
    expect(result.errors['user.email']).toEqual(['invalid email', 'too short']);
    expect(result.errors['items.0']).toEqual(['bad item']);
    expect(result.errors['/']).toEqual([
      'root error',
      'missing path',
      'empty string path',
    ]);
    expect(Object.hasOwn(result.errors, '__proto__')).toBe(true);
    expect(result.errors['__proto__']).toEqual(['proto error']);
    expect(Object.getPrototypeOf(result.errors)).toBe(Object.prototype);
  }
});

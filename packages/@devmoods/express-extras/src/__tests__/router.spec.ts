import { type } from 'arktype';
import express from 'express';

import { errorHandler } from '../errors.js';
import { after, before, jsonParser } from '../middleware.js';
import { createRouter } from '../router.js';
import { createTestClient } from '../vitest/index.js';

test('router', async () => {
  const productInput = type({
    name: 'string',
  });

  const productOutput = productInput.and({
    id: 'number',
  });

  const PRODUCTS = new Map<number, typeof productOutput.infer>();

  const router = createRouter();
  const subRouter = createRouter();

  router.use(jsonParser());
  router.use('/sub', subRouter.getRouter());

  router.post(
    '/products',
    {
      response: productOutput,
      request: productInput,
      successStatus: 201,
    },
    ({ body }) => {
      assertType<typeof productInput.infer>(body);

      const product = { id: PRODUCTS.size + 1, ...body };
      PRODUCTS.set(product.id, product);
      return product;
    },
  );

  router.put(
    '/products/:id',
    {
      response: productOutput,
      request: productInput,
    },
    ({ params, body }) => {
      assertType<typeof productInput.infer>(body);

      const product = { id: +params.id, ...body };
      PRODUCTS.set(product.id, product);
      return [200, product];
    },
  );

  const querySchema = type({ limit: 'string' });
  const bodySchema = type({ name: 'string' });
  router.put(
    '/products/:id/inspect',
    {
      response: bodySchema.and(querySchema),
      request: bodySchema,
      query: querySchema,
    },
    ({ body, query }) => {
      assertType<typeof bodySchema.infer>(body);
      assertType<typeof querySchema.infer>(query);

      return { ...body, ...query };
    },
  );

  router.get(
    '/products',
    {
      response: productOutput.array(),
    },
    () => {
      return Array.from(PRODUCTS.values());
    },
  );

  router.patch(
    '/products/:id',
    {
      response: productOutput,
      request: productInput.partial(),
    },
    ({ params, body }) => {
      assertType<Partial<typeof productInput.infer>>(body);

      const product = { ...PRODUCTS.get(+params.id)!, ...body };
      PRODUCTS.set(product.id, product);
      return product;
    },
  );

  router.delete('/products/:id', {}, ({ params }) => {
    assertType<{ id: string }>(params);

    PRODUCTS.delete(+params.id);
    return 204;
  });

  const app = express();
  app.use(before());
  app.use(router.getRouter());
  app.use(after());
  app.use(errorHandler());

  const client = await createTestClient(app);

  await expect(
    client.post('/products', {
      body: JSON.stringify({
        name: 'test',
      }),
    }),
  ).resolves.toMatchResponse(201, { id: 1, name: 'test' });

  await expect(
    client.put('/products/1', {
      body: JSON.stringify({
        name: 'test',
      }),
    }),
  ).resolves.toMatchResponse(200, { id: 1, name: 'test' });

  await expect(client.get('/products')).resolves.toMatchResponse(200, [
    { id: 1, name: 'test' },
  ]);

  await expect(
    client.patch('/products/1', { body: JSON.stringify({}) }),
  ).resolves.toMatchResponse(200, { id: 1, name: 'test' });

  await expect(
    client.patch('/products/1', { body: JSON.stringify({ name: 'new' }) }),
  ).resolves.toMatchResponse(200, { id: 1, name: 'new' });

  await expect(
    client.patch('/products/1', { body: JSON.stringify({ name: 1 }) }),
  ).resolves.toMatchResponse(400, {
    detail: 'Invalid Params',
    reason: { body: { name: ['name must be a string (was a number)'] } },
    status: 400,
    title: 'Bad Request',
    type: '/api/problems/bad-request',
  });

  await expect(
    client.put('/products/1/inspect?limit=10', {
      body: JSON.stringify({
        name: 'test',
      }),
    }),
  ).resolves.toMatchResponse(200, {
    limit: '10',
    name: 'test',
  });
});

test('router validates params for every method', async () => {
  const paramsSchema = type({ id: 'string >= 4' });

  const router = createRouter();
  router.use(jsonParser());

  router.get('/items/:id', { params: paramsSchema }, ({ params }) => {
    assertType<{ id: string }>(params);
    return { method: 'get', id: params.id };
  });
  router.post('/items/:id', { params: paramsSchema }, ({ params }) => ({
    method: 'post',
    id: params.id,
  }));
  router.put('/items/:id', { params: paramsSchema }, ({ params }) => ({
    method: 'put',
    id: params.id,
  }));
  router.patch('/items/:id', { params: paramsSchema }, ({ params }) => ({
    method: 'patch',
    id: params.id,
  }));
  router.delete('/items/:id', { params: paramsSchema }, ({ params }) => ({
    method: 'delete',
    id: params.id,
  }));

  const app = express();
  app.use(before());
  app.use(router.getRouter());
  app.use(after());
  app.use(errorHandler());

  const client = await createTestClient(app);

  for (const method of ['get', 'post', 'put', 'patch', 'delete'] as const) {
    await expect(client[method]('/items/x')).resolves.toMatchResponse(400, {
      detail: 'Invalid Params',
      reason: { params: { id: ['id must be at least length 4 (was 1)'] } },
      status: 400,
      title: 'Bad Request',
      type: '/api/problems/bad-request',
    });
    await expect(client[method]('/items/abcd')).resolves.toMatchResponse(200, {
      method,
      id: 'abcd',
    });
  }
});

test('router types params from the params schema', () => {
  const router = createRouter();

  router.get(
    '/items/:id/:slug',
    { params: type({ id: "'a' | 'b'", 'n?': 'string.numeric.parse' }) },
    /* v8 ignore next 4 -- @preserve */
    ({ params }) => {
      assertType<{ id: 'a' | 'b'; n?: number; slug: string }>(params);
      return 200;
    },
  );
});

test('router passes parsed values to the handler', async () => {
  const router = createRouter();
  router.use(jsonParser());

  router.post(
    '/items/:id',
    {
      params: type({ id: 'string.numeric.parse' }),
      query: type({ limit: 'string.numeric.parse' }),
      request: type({ name: 'string.trim', count: 'number = 1' }),
    },
    ({ params, query, body }) => {
      assertType<{ id: number }>(params);
      assertType<{ limit: number }>(query);
      assertType<{ name: string; count: number }>(body);

      return { params, query, body };
    },
  );

  const app = express();
  app.use(before());
  app.use(router.getRouter());
  app.use(after());
  app.use(errorHandler());

  const client = await createTestClient(app);

  await expect(
    client.post('/items/42?limit=10', {
      body: JSON.stringify({ name: '  test  ' }),
    }),
  ).resolves.toMatchResponse(200, {
    params: { id: 42 },
    query: { limit: 10 },
    body: { name: 'test', count: 1 },
  });
});

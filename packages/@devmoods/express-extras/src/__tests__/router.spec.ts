import { type } from 'arktype';
import express from 'express';

import { csrf } from '../csrf.js';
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
    csrf({ exempt: true }),
    ({ body, query }) => {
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

  router.delete('/products/:id', {}, ({ params }) => {
    PRODUCTS.delete(+params.id);
    return 204;
  });

  const app = express();
  app.use(before());
  app.use(router.getRouter());
  app.use(after());
  app.use(errorHandler());

  const client = await createTestClient(app);

  const postResponse = await client.post('/products', {
    body: JSON.stringify({
      name: 'test',
    }),
  });
  await expect(postResponse).toMatchResponse(201, { id: 1, name: 'test' });

  const putResponse = await client.put('/products/1', {
    body: JSON.stringify({
      name: 'test',
    }),
  });

  expect(putResponse).toMatchResponse(200, { id: 1, name: 'test' });

  const getResponse = await client.get('/products');
  expect(getResponse).toMatchResponse(200, [{ id: 1, name: 'test' }]);

  const putInspectResponse = await client.put('/products/1/inspect?limit=10', {
    body: JSON.stringify({
      name: 'test',
    }),
  });

  expect(putInspectResponse).toMatchResponse(200, {
    limit: '10',
    name: 'test',
  });
});

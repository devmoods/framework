import { type } from 'arktype';
import express from 'express';
import request from 'supertest';

import { after, before } from '../middleware.js';
import { createRouter } from '../router.js';

test('router', async () => {
  const productInput = type({
    name: 'string',
  });

  const productOutput = productInput.and({
    id: 'number',
  });

  const PRODUCTS = new Map<number, typeof productOutput.infer>();

  const router = createRouter();

  router.post('/products', productInput, productOutput, ({ body }) => {
    const product = { id: PRODUCTS.size + 1, ...body };
    PRODUCTS.set(product.id, product);
    return [200, product];
  });

  router.put(
    '/products/:id',
    productInput,
    productOutput,
    ({ params, body }) => {
      const product = { id: +params.id, ...body };
      PRODUCTS.set(product.id, product);
      return [200, product];
    },
  );

  router.get('/products', productOutput.array(), () => {
    return Array.from(PRODUCTS.values());
  });

  router.delete('/products/:id', ({ params }) => {
    PRODUCTS.delete(+params.id);
    return 204;
  });

  const app = express();
  app.use(before());
  app.use(router.getRouter());
  app.use(after());

  await request(app).put('/products/1').send({
    name: 'test',
  });

  const response = await request(app).get('/products');
  expect(response.body).toEqual([{ id: 1, name: 'test' }]);
});

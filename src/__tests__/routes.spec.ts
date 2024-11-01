import express from 'express';
import request from 'supertest';

import { route } from '../middleware.js';
import { createDocsRouter, parseRoutes } from '../routes.js';
import { validateBody, validateQuery } from '../validate.js';

test('createDocsRouter', async () => {
  const app = express();
  app.get(
    '/users/:id',
    route(() => 200),
  );
  app.use('/docs', createDocsRouter(app));

  const response = await request(app).get('/docs');
  expect(response.body.routes.length).toEqual(1);
});

test('parseRoutes()', () => {
  const app = express();
  expect(parseRoutes(app)).toEqual([]);

  /* c8 ignore next 6 */
  app.get(
    '/',
    route(() => {
      return 200;
    }),
  );

  expect(parseRoutes(app)).toEqual([
    {
      path: '/',
      method: 'GET',
      params: null,
      query: null,
      body: null,
    },
  ]);
});

test('parseRoutes() with params', () => {
  const app = express();
  expect(parseRoutes(app)).toEqual([]);

  /* c8 ignore next 6 */
  app.get(
    '/users/:id',
    route(() => {
      return 200;
    }),
  );

  expect(parseRoutes(app)).toEqual([
    {
      path: '/users/:id',
      method: 'GET',
      params: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
      body: null,
      query: null,
    },
  ]);
});

test('parseRoutes() validation schemas', () => {
  const app = express();

  app.post(
    '/users',
    validateBody({
      type: 'object',
      properties: { name: { type: 'string' } },
      required: ['name'],
    }),
    validateQuery({
      type: 'object',
      properties: { key: { type: 'number' } },
    }),
    /* c8 ignore next 3 */
    route(() => {
      return 201;
    }),
  );

  expect(parseRoutes(app)).toEqual([
    {
      path: '/users',
      method: 'POST',
      params: null,
      query: {
        type: 'object',
        properties: { key: { type: 'number' } },
      },
      body: {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
      },
    },
  ]);
});

test('parseRoutes(): nested', () => {
  const app = express();
  const a = express.Router();
  a.get(
    '/a',
    route(() => 200),
  );
  app.use('/a', a);
  const b = express.Router();
  b.post(
    '/a/{:name}',
    route(() => 200),
  );
  app.use('/b', b);

  expect(parseRoutes(app).map((r) => r.path)).toEqual(['/a/a', '/b/a/{:name}']);
});

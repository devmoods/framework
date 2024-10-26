import express from 'express';

import { route } from '../middleware.js';
import { parseRoutes } from '../routes.js';
import { validateBody, validateQuery } from '../validate.js';

test('parseRoutes()', () => {
  const app = express();
  expect(parseRoutes(app)).toEqual([]);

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
      params: {
        type: 'object',
        properties: {},
        required: [],
      },
      query: null,
      body: null,
    },
  ]);
});

test('parseRoutes() with params', () => {
  const app = express();
  expect(parseRoutes(app)).toEqual([]);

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
    route(() => {
      return 201;
    }),
  );

  expect(parseRoutes(app)).toEqual([
    {
      path: '/users',
      method: 'POST',
      params: {
        type: 'object',
        properties: {},
        required: [],
      },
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

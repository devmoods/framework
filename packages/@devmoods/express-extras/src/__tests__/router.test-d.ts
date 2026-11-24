import express, { type Request, type RequestHandler } from 'express';

import { route } from '../middleware.js';
import { createRouter } from '../router.js';
import { createDocsRouter } from '../routes.js';

const router = createRouter();
const middleware: RequestHandler = (req, res, next) => next();

test('use() accepts createDocsRouter()', () => {
  const docs = createDocsRouter(express());

  router.use(docs);
  router.use('/docs', docs);
  router.use('/docs', middleware, docs);
});

test('use() accepts handlers from route()', () => {
  router.use(route(() => 200));
  router.use(
    '/path',
    route(() => 200),
  );
  router.use(
    '/path',
    middleware,
    route(() => 200),
  );
  router.use(
    '/path',
    middleware,
    route<{ name: string }, { page: string }, { ok: boolean }, 'id'>(() => 200),
  );
});

test('use() accepts plain middleware and routers', () => {
  router.use(middleware, middleware);
  router.use('/path', middleware, express.Router());
  router.use('/path', createRouter().getRouter());
});

test('use() infers the types of inline handlers', () => {
  router.use((req, _res, next) => {
    expectTypeOf(req.params).toEqualTypeOf<Request['params']>();
    expectTypeOf(req.query).toEqualTypeOf<Request['query']>();
    next();
  });
  router.use('/path', middleware, (req, _res, next) => {
    expectTypeOf(req.params).toEqualTypeOf<Request['params']>();
    expectTypeOf(req.query).toEqualTypeOf<Request['query']>();
    next();
  });
});

test('use() rejects what is not a handler', () => {
  // @ts-expect-error not a handler
  router.use('/path', 'not a handler');
  // @ts-expect-error not a handler
  router.use('/path', createRouter());
});

import { type } from 'arktype';
import express from 'express';

import { createExpressServer } from '../listen.js';
import { route } from '../middleware.js';
import { createRouter } from '../router.js';
import {
  convertPathToOperationId,
  createDocsRouter,
  extractTagsFromPath,
  parseRoutes,
  toOpenAPISpec,
} from '../routes.js';
import {
  jsonSchema,
  validateBody,
  validateQuery,
  validateStandardSchema,
} from '../validate.js';
import { createTestClient } from '../vitest/index.js';

test('createDocsRouter', async () => {
  const app = express();
  app.get(
    '/api/users/:id',
    route(() => 200),
  );
  app.use('/docs-default', createDocsRouter(app));
  app.use(
    '/docs',
    createDocsRouter(app, {
      title: 'Custom API',
      version: '2.0.0',
      description: 'API description',
      servers: [{ url: 'https://example.com' }],
    }),
  );

  const client = await createTestClient(app);

  const defaultSpec = (await client.get('/docs-default')).jsonData as any;
  expect(defaultSpec.info).toEqual({
    title: 'API Documentation',
    version: '1.0.0',
  });

  const response = await client.get('/docs');
  const spec = response.jsonData as any;
  expect(Object.keys(spec.paths).length).toEqual(1);
  expect(spec.info).toEqual({
    title: 'Custom API',
    version: '2.0.0',
    description: 'API description',
  });
  expect(spec.servers).toEqual([{ url: 'https://example.com' }]);
  expect(spec.title).toBeUndefined();
  expect(spec.version).toBeUndefined();
  expect(spec.description).toBeUndefined();
});

test('parseRoutes() and toOpenAPISpec() handle chained app.route() methods and route.all()', () => {
  const app = express();
  app
    .route('/api/items')
    .get(
      validateQuery({ type: 'object', properties: { q: { type: 'string' } } }),
      () => {},
    )
    .post(
      validateBody({
        type: 'object',
        properties: { name: { type: 'string' } },
      }),
      () => {},
    );
  app.route('/api/catch-all').all(() => {});

  const routes = parseRoutes(app);
  expect(routes.map((r) => `${r.method} ${r.path}`)).toEqual([
    'GET /api/items',
    'POST /api/items',
    'ALL /api/catch-all',
  ]);
  expect(routes[0]!.query).toEqual({
    type: 'object',
    properties: { q: { type: 'string' } },
  });
  expect(routes[0]!.body).toBeNull();
  expect(routes[1]!.body).toEqual({
    type: 'object',
    properties: { name: { type: 'string' } },
  });
  expect(routes[1]!.query).toBeNull();

  const spec = toOpenAPISpec(app);
  expect(Object.keys(spec.paths['/api/items'])).toEqual(['get', 'post']);
  expect(spec.paths['/api/catch-all']).toBeUndefined();
});

test('parseRoutes() complex app', () => {
  const app = createExpressServer(express());
  const reviews = express.Router();
  reviews.get('/', () => {});
  reviews.put('*', () => {});
  reviews.get('/:id?', () => {});
  reviews.use(['/a', '/a/:id?', '/b'], () => {});
  reviews.get('/b', () => {});
  reviews.get('/path/with/optional/:param?', () => {});

  const users = createRouter();
  users.get('/*', {}, () => {});
  users.use('/k', reviews);

  app.get('/', () => {});
  app.get('/*', () => {});
  app.use('/reviews(/:id)', reviews);
  app.use('/v2/reviews/:type?/:id?/', reviews);
  app.get('/abc?d', () => {});
  app.get('/ab*cd', () => {});
  app.get('/a(bc)?d', () => {});
  app.get('/simple-optional/:id?', () => {});
  app.get('/path/with/optional/:param?', () => {});
  app.post('/api/optional/:version?/data', () => {});
  app.use('/string-path', express.static('public'));
  app.use('*', (req, res, next) => next());
  app.get(['/api/v1', '/api/v2/*'], () => {});
  app.use('/users', users.getRouter());
  app.put('/:type(discussion|page)/:id', () => {});
  app.get(new RegExp('/:what(chat|message)/:id'), () => {});
  app.get('/api/:version/users/:userId/posts/:postId?', () => {});
  app.get('/complex/:param1([a-z]+)/:param2(\\d+)', () => {});
  app.post(
    '/nested/:category/:subcategory/:id([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})',
    () => {},
  );
  // Routes specifically designed to trigger mapKeysToPath with different key types
  app.get('/required/:userId/(.+)', () => {}); // Required parameter
  app.get('/optional/:postId?', () => {}); // Optional parameter
  app.get('/mixed/:userId/:postId?', () => {}); // Both required and optional
  app.get('/complex/:category([a-z]+)/:id?', () => {}); // Pattern with optional

  expect(parseRoutes(app)).not.toEqual([]);
  expect(
    toOpenAPISpec(app, {
      description: 'test',
      title: 'test',
      version: 'test',
    }),
  ).toBeDefined();

  expect(
    parseRoutes(app).map((r) => `${r.method} ${r.path}`),
  ).toMatchSnapshot();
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
      response: null,
      successStatus: null,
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
      response: null,
      successStatus: null,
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
      response: null,
      successStatus: null,
    },
  ]);
});

test('parseRoutes() all', () => {
  const app = express();

  app.post(
    '/users',
    validateStandardSchema({
      body: jsonSchema({
        type: 'object',
        properties: { name: { type: 'string' } },
      }),
      query: jsonSchema({ type: 'object', properties: {} }),
      response: jsonSchema({ type: 'object', properties: {} }),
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
        properties: {},
      },
      body: {
        type: 'object',
        properties: {
          name: { type: 'string' },
        },
      },
      response: {
        type: 'object',
        properties: {},
      },
      successStatus: null,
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

test('extractTagsFromPath', () => {
  expect(extractTagsFromPath('/api/v1/users')).toEqual(['Users']);
  expect(extractTagsFromPath('/api/users')).toEqual(['Users']);
});

test('convertPathToOperationId', () => {
  expect(convertPathToOperationId('GET', '/api/v1/super-users')).toEqual(
    'getSuperUsers',
  );
  expect(convertPathToOperationId('GET', '/api/super-users')).toEqual(
    'getSuperUsers',
  );
  expect(convertPathToOperationId('GET', '/api/user_settings')).toEqual(
    'getUserSettings',
  );
  expect(convertPathToOperationId('GET', '/api/users/{id}')).toEqual(
    'getUsersById',
  );
  expect(convertPathToOperationId('GET', '/api/users/id')).toEqual(
    'getUsersId',
  );
  expect(
    convertPathToOperationId('PUT', '/api/users/{userId}/posts/{post_id}'),
  ).toEqual('putUsersByUserIdPostsByPostId');
  expect(convertPathToOperationId('GET', '/api/files/{name}.{ext}')).toEqual(
    'getFilesByNameByExt',
  );
  expect(
    convertPathToOperationId('GET', '/api/v2/users', { includeVersion: true }),
  ).toEqual('getV2Users');
});

test('toOpenAPISpec generates unique operationIds for colliding routes', () => {
  const app = express();

  app.get('/api/v1/users', () => {});
  app.get('/api/v2/users', () => {});
  app.get('/api/users', () => {});
  app.get('/api/users/:id', () => {});
  app.get('/api/users/id', () => {});
  app.get('/api/user-settings', () => {});
  app.get('/api/user_settings', () => {});
  app.get('/api/user.settings', () => {});
  app.post('/api/v1/users', () => {});
  // Registering the same method and path again keeps its operationId
  app.get('/api/v1/users', () => {});

  const spec = toOpenAPISpec(app);
  const operationIds = Object.entries(spec.paths).flatMap(([path, methods]) =>
    Object.entries(methods as Record<string, { operationId: string }>).map(
      ([method, operation]) => `${method} ${path}: ${operation.operationId}`,
    ),
  );

  expect(operationIds).toEqual([
    'get /api/v1/users: getUsers',
    'post /api/v1/users: postUsers',
    'get /api/v2/users: getV2Users',
    'get /api/users: getUsers2',
    'get /api/users/{id}: getUsersById',
    'get /api/users/id: getUsersId',
    'get /api/user-settings: getUserSettings',
    'get /api/user_settings: getUserSettings2',
    'get /api/user.settings: getUserSettings3',
  ]);
});

test('toOpenAPISpec', () => {
  const app = express();

  const router = createRouter();
  router.get(
    '/',
    {
      query: type({ limit: 'string.numeric' }),
      response: type({ success: 'boolean' }),
    },
    () => {
      return [200, { success: true }];
    },
  );

  router.post(
    '/:id',
    {
      request: type({ name: 'string' }),
      response: type({ success: 'boolean' }),
    },
    () => {
      return { success: true };
    },
  );

  app.get(
    '/skip',
    route(() => 200),
  );
  app.use('/api/v1', router.getRouter());

  expect(toOpenAPISpec(app)).toMatchSnapshot();
});

test('toOpenAPISpec uses successStatus when provided', () => {
  const app = express();

  const router = createRouter();
  router.post(
    '/create',
    {
      response: type({ id: 'number' }),
      successStatus: 201,
    },
    () => {
      return [201, { id: 1 }];
    },
  );

  app.use('/api/v1', router.getRouter());

  const spec = toOpenAPISpec(app);
  expect(spec.paths['/api/v1/create'].post.responses).toHaveProperty('201');
});

test('toOpenAPISpec expands optional path parameters into valid paths', () => {
  const app = express();

  app.get('/api/users/:id?', () => {});
  app.get('/api/posts/:category([a-z]+)/:id?', () => {});
  app.post('/api/optional/:version?/data', () => {});

  const spec = toOpenAPISpec(app);

  expect(Object.keys(spec.paths)).toEqual([
    '/api/users',
    '/api/users/{id}',
    '/api/posts/{category}',
    '/api/posts/{category}/{id}',
    '/api/optional/data',
    '/api/optional/{version}/data',
  ]);
  expect(spec.paths['/api/users'].get.parameters).toEqual([]);
  expect(spec.paths['/api/users/{id}'].get.parameters).toEqual([
    {
      name: 'id',
      in: 'path',
      required: true,
      schema: { type: 'string' },
    },
  ]);

  for (const [path, pathItem] of Object.entries(spec.paths)) {
    expect(path).not.toMatch(/[?()]/);
    for (const operation of Object.values(pathItem as Record<string, any>)) {
      const pathParameters = operation.parameters.filter(
        (parameter: any) => parameter.in === 'path',
      );
      expect(pathParameters.every((parameter: any) => parameter.required)).toBe(
        true,
      );
      expect(
        pathParameters.map((parameter: any) => parameter.name).sort(),
      ).toEqual(
        [...path.matchAll(/{([^}]+)}/g)].map((match) => match[1]).sort(),
      );
    }
  }
});

test('toOpenAPISpec uses params schema for path parameters', () => {
  const app = express();

  const router = createRouter();
  router.get(
    '/posts/:id/:slug',
    { params: type({ id: 'string.uuid' }) },
    /* v8 ignore next -- @preserve */
    () => 200,
  );

  app.use('/api', router.getRouter());

  const spec = toOpenAPISpec(app);
  expect(spec.paths['/api/posts/{id}/{slug}'].get.parameters).toMatchObject([
    {
      name: 'id',
      in: 'path',
      required: true,
      schema: { format: 'uuid' },
    },
    { name: 'slug', in: 'path', required: true, schema: { type: 'string' } },
  ]);
});

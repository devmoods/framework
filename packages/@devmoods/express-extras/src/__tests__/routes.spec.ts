import { type } from 'arktype';
import express, { type RequestHandler } from 'express';

import { route } from '../middleware.js';
import { createRouter, mount } from '../router.js';
import {
  convertPathToOperationId,
  createDocsRouter,
  extractTagsFromPath,
  parseRoutes,
  toOpenAPISpec,
} from '../routes.js';
import { validateBody, validateQuery } from '../validate.js';
import { createTestClient } from '../vitest/index.js';

const passThrough: RequestHandler = (_req, _res, next) => next();

const optionalCommentId = '{/:commentId}';

test('createDocsRouter', async () => {
  const app = express();
  const api = createRouter();
  api.get('/users/:id', {}, () => 200);
  mount(app, '/api', api);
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
  expect(Object.keys(spec.paths)).toEqual(['/api/users/{id}']);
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

test('createDocsRouter sees routes added after it', async () => {
  const app = express();
  const api = createRouter();
  api.use('/docs', createDocsRouter(app));
  mount(app, '/api', api);
  api.get('/later', {}, () => 200);

  const client = await createTestClient(app);
  const spec = (await client.get('/api/docs')).jsonData as any;
  expect(Object.keys(spec.paths)).toEqual(['/api/later']);
});

test('parseRoutes() on an app without mount() says what to do', () => {
  const app = express();
  const api = createRouter();
  api.get('/', {}, () => 200);
  app.use('/api', api.getRouter());

  expect(() => parseRoutes(app)).toThrow(/mount\(app, path, router\)/);
});

test('mount() serves the routers like app.use()', async () => {
  const app = express();
  const a = createRouter();
  a.get('/hello', {}, () => [200, { from: 'a' }]);
  const b = createRouter();
  b.get('/hello', {}, () => [200, { from: 'b' }]);
  const plain = express.Router();
  plain.get('/hello', (_req, res) => {
    res.json({ from: 'plain' });
  });
  const seen: string[] = [];

  mount(app, '/a', a);
  mount(
    app,
    '/b',
    (req, _res, next) => {
      seen.push(req.originalUrl);
      next();
    },
    b.getRouter(),
  );
  mount(app, '/plain', plain);

  const client = await createTestClient(app);
  await expect(await client.get('/a/hello')).toMatchResponse(200, {
    from: 'a',
  });
  await expect(await client.get('/b/hello')).toMatchResponse(200, {
    from: 'b',
  });
  await expect(await client.get('/plain/hello')).toMatchResponse(200, {
    from: 'plain',
  });
  expect(seen).toEqual(['/b/hello']);

  // Routes of plain Express routers are not known.
  expect(parseRoutes(app).map((r) => `${r.method} ${r.path}`)).toEqual([
    'GET /a/hello',
    'GET /b/hello',
  ]);
});

test('parseRoutes() follows typed routers in the order they were added', () => {
  const app = express();
  const api = createRouter();
  const users = createRouter();
  const posts = createRouter();
  const comments = createRouter();
  const plain = express.Router();
  plain.get('/hidden', passThrough);

  users.get('/', {}, () => 200);
  users.post('/', {}, () => 201);
  posts.put('/:postId', {}, () => 200);
  posts.use('/:postId/comments', comments.getRouter());
  comments.delete(optionalCommentId, {}, () => 200);

  api.get('/first', {}, () => 200);
  api.use('/users', users.getRouter());
  api.use('/users/:userId/posts', passThrough, posts);
  api.use(plain);
  api.get('/last', {}, () => 200);
  mount(app, '/api/v1', api);
  mount(app, '/api/v2', users);

  expect(parseRoutes(app).map((r) => `${r.method} ${r.path}`)).toEqual([
    'GET /api/v1/first',
    'GET /api/v1/users/',
    'POST /api/v1/users/',
    'PUT /api/v1/users/:userId/posts/:postId',
    `DELETE /api/v1/users/:userId/posts/:postId/comments${optionalCommentId}`,
    'GET /api/v1/last',
    'GET /api/v2/',
    'POST /api/v2/',
  ]);

  // Paths are relative to a typed router.
  expect(parseRoutes(posts).map((r) => `${r.method} ${r.path}`)).toEqual([
    'PUT /:postId',
    `DELETE /:postId/comments${optionalCommentId}`,
  ]);

  // Path parameters of the mount paths are included.
  expect(parseRoutes(app).find((r) => r.method === 'DELETE')?.params).toEqual({
    type: 'object',
    properties: {
      userId: { type: 'string' },
      postId: { type: 'string' },
      commentId: { type: 'string' },
    },
    required: ['userId', 'postId'],
  });
});

test('a missing handler gives the Express error', () => {
  const message = /argument handler must be a function/;
  expect(() => createRouter().use('/x', undefined as any)).toThrow(message);
  expect(() => mount(express(), '/x', undefined as any)).toThrow(message);
});

test('parseRoutes() finds routers from another copy of the package', () => {
  // Another copy has its own TypedRouter class, but the same Symbol.for() key.
  const key = Symbol.for('@devmoods/express-extras/routes');
  const other = createRouter();
  other.get('/other', {}, () => 200);
  const otherRouter = express.Router();
  Object.defineProperty(otherRouter, key, { value: (other as any)[key] });

  const app = express();
  const api = createRouter();
  api.use('/x', otherRouter);
  mount(app, '/api', api);
  mount(app, '/y', otherRouter);

  expect(parseRoutes(app).map((r) => r.path)).toEqual([
    '/api/x/other',
    '/y/other',
  ]);
});

test('parseRoutes() mounted without a path', () => {
  const app = express();
  const api = createRouter();
  const sub = createRouter();
  sub.get('/sub', {}, () => 200);
  api.use(passThrough, sub);
  mount(app, '/', api);

  expect(parseRoutes(app).map((r) => r.path)).toEqual(['/sub']);
});

test('parseRoutes() stops when a router is mounted inside itself', () => {
  const a = createRouter();
  const b = createRouter();
  a.get('/a', {}, () => 200);
  b.get('/b', {}, () => 200);
  a.use('/b', b);
  b.use('/a', a);

  expect(parseRoutes(a).map((r) => r.path)).toEqual(['/a', '/b/b']);
});

test('parseRoutes()', () => {
  const app = express();
  const api = createRouter();
  mount(app, '/', api);
  expect(parseRoutes(app)).toEqual([]);

  api.get('/', {}, () => 200);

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
  const api = createRouter();
  api.get('/users/:id/files/:name{.:ext}', {}, () => 200);

  expect(parseRoutes(api)).toEqual([
    {
      path: '/users/:id/files/:name{.:ext}',
      method: 'GET',
      params: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          ext: { type: 'string' },
        },
        required: ['id', 'name'],
      },
      body: null,
      query: null,
      response: null,
      successStatus: null,
    },
  ]);
});

test('parseRoutes() validation schemas', () => {
  const api = createRouter();
  api.post(
    '/users/:id',
    {
      request: type({ name: 'string' }),
      query: type({ 'key?': 'number' }),
      params: type({ id: 'string.uuid' }),
      response: type({ ok: 'boolean' }),
      successStatus: 201,
    },
    () => [201, { ok: true }],
  );

  expect(parseRoutes(api)).toEqual([
    {
      path: '/users/:id',
      method: 'POST',
      params: {
        type: 'object',
        properties: { id: expect.objectContaining({ format: 'uuid' }) },
        required: ['id'],
      },
      query: expect.objectContaining({
        type: 'object',
        properties: { key: { type: 'number' } },
      }),
      body: expect.objectContaining({
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
      }),
      response: expect.objectContaining({
        type: 'object',
        properties: { ok: { type: 'boolean' } },
      }),
      successStatus: 201,
    },
  ]);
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

test('parseRoutes() takes schemas from validateBody() and the like in the middleware', () => {
  const api = createRouter();
  api.post(
    '/items',
    { query: type({ 'page?': 'string' }) },
    passThrough,
    validateBody({
      type: 'object',
      properties: { name: { type: 'string' } },
    }),
    validateQuery({
      type: 'object',
      properties: { limit: { type: 'number' } },
    }),
    () => 201,
  );

  const [item] = parseRoutes(api);
  expect(item.body).toEqual({
    type: 'object',
    properties: { name: { type: 'string' } },
  });
  // The last one wins, as before.
  expect(item.query).toEqual({
    type: 'object',
    properties: { limit: { type: 'number' } },
  });
});

test('toOpenAPISpec generates unique operationIds for colliding routes', () => {
  const api = createRouter();

  api.get('/api/v1/users', {}, () => 200);
  api.get('/api/v2/users', {}, () => 200);
  api.get('/api/users', {}, () => 200);
  api.get('/api/users/:id', {}, () => 200);
  api.get('/api/users/id', {}, () => 200);
  api.get('/api/user-settings', {}, () => 200);
  api.get('/api/user_settings', {}, () => 200);
  api.get('/api/user.settings', {}, () => 200);
  api.post('/api/v1/users', {}, () => 200);
  // Registering the same method and path again keeps its operationId
  api.get('/api/v1/users', {}, () => 200);

  const spec = toOpenAPISpec(api);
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

  router.patch(
    '/:id',
    {
      request: type({ 'name?': 'string' }),
      response: type({ success: 'boolean' }),
    },
    () => {
      return { success: true };
    },
  );

  // Only paths under /api/ are in the spec.
  const other = createRouter();
  other.get('/skip', {}, () => 200);
  app.get(
    '/plain',
    route(() => 200),
  );
  mount(app, '/', other);
  mount(app, '/api/v1', router);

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

  mount(app, '/api/v1', router);

  const spec = toOpenAPISpec(app);
  expect(spec.paths['/api/v1/create'].post.responses).toHaveProperty('201');
});

test('toOpenAPISpec expands optional path parameters into valid paths', () => {
  const api = createRouter();

  api.get('/users{/:id}', {}, () => 200);
  api.get('/posts/:category{/:id}', {}, () => 200);
  api.post('/optional{/:version}/data', {}, () => 200);

  const app = express();
  mount(app, '/api', api);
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

test('parseRoutes() and toOpenAPISpec read the path syntax', () => {
  const api = createRouter();
  api.get('/users{/:id}/delete', {}, () => 200);
  api.get('/files/:file{.:ext}', {}, () => 200);
  api.get('/a/:a{/:b{/:c}}', {}, () => 200);
  api.get('/assets/*path', {}, () => 200);
  api.get('/q/:"user-id"', {}, () => 200);
  api.get('/x\\*y/:id', {}, () => 200);
  api.get('/w/*"my-path"', {}, () => 200);
  api.get('/f/:file.:ext', {}, () => 200);
  api.get('/r/:from-:to', {}, () => 200);
  api.get('/n/:fjør/x', {}, () => 200);

  const app = express();
  mount(app, '/api', api);

  expect(
    parseRoutes(app).map(({ path, params }) => [
      path,
      Object.keys(params!.properties),
      params!.required,
    ]),
  ).toEqual([
    ['/api/users{/:id}/delete', ['id'], []],
    ['/api/files/:file{.:ext}', ['file', 'ext'], ['file']],
    ['/api/a/:a{/:b{/:c}}', ['a', 'b', 'c'], ['a']],
    ['/api/assets/*path', ['path'], ['path']],
    ['/api/q/:"user-id"', ['user-id'], ['user-id']],
    ['/api/x\\*y/:id', ['id'], ['id']],
    ['/api/w/*"my-path"', ['my-path'], ['my-path']],
    ['/api/f/:file.:ext', ['file', 'ext'], ['file', 'ext']],
    ['/api/r/:from-:to', ['from', 'to'], ['from', 'to']],
    ['/api/n/:fjør/x', ['fjør'], ['fjør']],
  ]);

  const spec = toOpenAPISpec(app);
  expect(Object.keys(spec.paths)).toEqual([
    '/api/users/delete',
    '/api/users/{id}/delete',
    '/api/files/{file}',
    '/api/files/{file}.{ext}',
    '/api/a/{a}',
    '/api/a/{a}/{b}',
    '/api/a/{a}/{b}/{c}',
    '/api/assets/{path}',
    '/api/q/{user-id}',
    '/api/x*y/{id}',
    '/api/w/{my-path}',
    '/api/f/{file}.{ext}',
    '/api/r/{from}-{to}',
    '/api/n/{fjør}/x',
  ]);
  expect(
    spec.paths['/api/a/{a}/{b}'].get.parameters.map((p: any) => p.name),
  ).toEqual(['a', 'b']);
});

test('Express ends a param name where parseRoutes() does', async () => {
  const app = express();
  const api = createRouter();
  api.get('/f/:file.:ext', {}, (req) => [200, req.params]);
  api.get('/w/*path', {}, (req) => [200, req.params]);
  api.get('/n/:fjør/x', {}, (req) => [200, req.params]);
  mount(app, '/', api);

  const client = await createTestClient(app);
  expect((await client.get('/f/notes.txt')).jsonData).toEqual({
    file: 'notes',
    ext: 'txt',
  });
  expect((await client.get('/w/a/b')).jsonData).toEqual({ path: ['a', 'b'] });
  expect((await client.get('/n/fjell/x')).jsonData).toEqual({ fjør: 'fjell' });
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

  mount(app, '/api', router);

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

import { Ajv } from 'ajv';
import { type } from 'arktype';

import { BadRequest, Conflict, errorHandler, makeError } from '../errors.js';
import { type RequestHandler } from '../http/types.js';
import { impress } from '../listen.js';
import { before, route } from '../middleware.js';
import { createRouter } from '../router.js';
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
  const app = createRouter();
  const api = createRouter();
  api.get('/users/:id', {}, () => 200);
  app.use('/api', api);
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

test('createDocsRouter keeps the components of the app', async () => {
  const app = createRouter();
  const components = {
    securitySchemes: { token: { type: 'http', scheme: 'bearer' } },
    schemas: { Cabin: { type: 'object' } },
  };
  const ownProblem = { type: 'object', title: 'Own' };
  app.use('/docs', createDocsRouter(app, { components }));
  app.use(
    '/docs-own-problem',
    createDocsRouter(app, {
      components: { schemas: { Problem: ownProblem } },
    }),
  );
  const client = await createTestClient(app);

  const spec = (await client.get('/docs')).jsonData as any;
  const ownSpec = (await client.get('/docs-own-problem')).jsonData as any;

  expect(spec.components).toEqual({
    securitySchemes: components.securitySchemes,
    schemas: {
      Cabin: { type: 'object' },
      Problem: toOpenAPISpec(app).components.schemas.Problem,
    },
  });
  expect(ownSpec.components).toEqual({ schemas: { Problem: ownProblem } });
});

test('createDocsRouter sees routes added after it', async () => {
  const app = createRouter();
  const api = createRouter();
  api.use('/docs', createDocsRouter(app));
  app.use('/api', api);
  api.get('/later', {}, () => 200);

  const client = await createTestClient(app);
  const spec = (await client.get('/api/docs')).jsonData as any;

  expect(Object.keys(spec.paths)).toEqual(['/api/later']);
});

test('app.use() serves mounted routers and exposes their routes', async () => {
  const app = createRouter();
  const a = createRouter();
  a.get('/hello', {}, () => [200, { from: 'a' }]);
  const b = createRouter();
  b.get('/hello', {}, () => [200, { from: 'b' }]);
  const seen: string[] = [];

  app.use('/a', a);
  app.use(
    '/b',
    (req, _res, next) => {
      seen.push(req.originalUrl);
      next();
    },
    b,
  );

  const client = await createTestClient(app);

  await expect(await client.get('/a/hello')).toMatchResponse(200, {
    from: 'a',
  });
  await expect(await client.get('/b/hello')).toMatchResponse(200, {
    from: 'b',
  });
  expect(seen).toEqual(['/b/hello']);

  expect(parseRoutes(app).map((r) => `${r.method} ${r.path}`)).toEqual([
    'GET /a/hello',
    'GET /b/hello',
  ]);
});

test('parseRoutes() follows typed routers in the order they were added', () => {
  const app = createRouter();
  const api = createRouter();
  const users = createRouter();
  const posts = createRouter();
  const comments = createRouter();

  users.get('/', {}, () => 200);
  users.post('/', {}, () => 201);
  posts.put('/:postId', {}, () => 200);
  posts.use('/:postId/comments', comments);
  comments.delete(optionalCommentId, {}, () => 200);

  api.get('/first', {}, () => 200);
  api.use('/users', users);
  api.use('/users/:userId/posts', passThrough, posts);
  api.get('/last', {}, () => 200);
  app.use('/api/v1', api);
  app.use('/api/v2', users);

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

test('a missing handler throws a TypeError', () => {
  const message = /argument handler must be a function/;

  expect(() => createRouter().use('/x', undefined as any)).toThrow(message);
});

test('parseRoutes() finds routers from another copy of the package', () => {
  // Another copy has its own TypedRouter, but the same Symbol.for() key.
  const key = Symbol.for('@devmoods/express-extras/routes');
  const other = createRouter();
  other.get('/other', {}, () => 200);
  const otherRouter: RequestHandler = (_req, _res, next) => next();
  Object.defineProperty(otherRouter, key, { value: (other as any)[key] });

  const app = createRouter();
  const api = createRouter();
  api.use('/x', otherRouter);
  app.use('/api', api);
  app.use('/y', otherRouter);

  expect(parseRoutes(app).map((r) => r.path)).toEqual([
    '/api/x/other',
    '/y/other',
  ]);
});

test('parseRoutes() mounted without a path', () => {
  const app = createRouter();
  const api = createRouter();
  const sub = createRouter();
  sub.get('/sub', {}, () => 200);
  api.use(passThrough, sub);
  app.use('/', api);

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
  const app = createRouter();
  const api = createRouter();
  app.use('/', api);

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
  const app = createRouter();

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
  app.use('/', other);
  app.use('/api/v1', router);

  expect(toOpenAPISpec(app)).toMatchSnapshot();
});

test('toOpenAPISpec and createDocsRouter take a pathPrefix', async () => {
  const app = createRouter();
  app.get('/v2/users', {}, () => 200);
  app.get('/api/users', {}, () => 200);
  app.get('/', {}, () => 200);

  const paths = (options?: { pathPrefix?: string }) =>
    Object.keys(toOpenAPISpec(app, undefined, options).paths);

  expect(paths()).toEqual(['/api/users']);
  expect(paths({ pathPrefix: '/v2/' })).toEqual(['/v2/users']);
  expect(paths({ pathPrefix: '/' })).toEqual(['/v2/users', '/api/users', '/']);

  app.use('/docs', createDocsRouter(app, {}, { pathPrefix: '/v2/' }));
  const client = await createTestClient(app);
  const response = await client.get<{ paths: object }>('/docs');

  expect(Object.keys(response.jsonData!.paths)).toEqual(['/v2/users']);
});

test('toOpenAPISpec uses successStatus when provided', () => {
  const app = createRouter();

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

  app.use('/api/v1', router);

  const spec = toOpenAPISpec(app);

  expect(spec.paths['/api/v1/create'].post.responses).toHaveProperty('201');
});

test('the errors in the spec have the body that errorHandler() answers with', async () => {
  const email = type({ email: 'string.email' });
  const app = impress();
  app.use(before({ csrf: false }));
  app.post('/api/body', { request: email }, () => 200);
  app.get('/api/query', { query: email }, () => 200);
  app.get('/api/message', {}, () => {
    throw BadRequest('Pick a date');
  });
  app.get('/api/fields', {}, () => {
    throw BadRequest({ date: ['Pick a date'] });
  });
  app.get('/api/conflict', {}, () => {
    throw Conflict();
  });
  app.get('/api/crash', {}, () => {
    throw new Error('Secret');
  });
  app.use(errorHandler({ onError: () => {} }));

  const spec = toOpenAPISpec(app);
  const { Problem } = spec.components.schemas;
  const validate = new Ajv().compile({
    ...Problem,
    additionalProperties: false,
  });
  const client = await createTestClient(app, { retryOn: () => () => false });

  const getError = async (method: 'get' | 'post', path: string) => {
    const { responses } = spec.paths[path][method];
    const { status, jsonData } = await client[method]<any>(path, {
      ...(method === 'post' && { body: '{}' }),
    });
    const documented =
      responses[status] ?? responses[`${Math.floor(status / 100)}XX`];

    expect(documented.content['application/json'].schema).toEqual({
      $ref: '#/components/schemas/Problem',
    });

    validate(jsonData);

    expect({ path, errors: validate.errors }).toEqual({ path, errors: null });

    return [status, jsonData.reason];
  };

  await expect(getError('post', '/api/body')).resolves.toEqual([
    400,
    { body: { email: [expect.any(String)] } },
  ]);
  await expect(getError('get', '/api/query')).resolves.toEqual([
    400,
    { query: { email: [expect.any(String)] } },
  ]);
  await expect(getError('get', '/api/message')).resolves.toEqual([
    400,
    'Pick a date',
  ]);
  await expect(getError('get', '/api/fields')).resolves.toEqual([
    400,
    { date: ['Pick a date'] },
  ]);
  await expect(getError('get', '/api/conflict')).resolves.toEqual([
    409,
    undefined,
  ]);
  await expect(getError('get', '/api/crash')).resolves.toEqual([
    500,
    undefined,
  ]);

  // The messages for a field are always a list
  expect(
    validate({
      type: 'x',
      title: 'x',
      detail: '',
      status: 400,
      reason: { body: { email: 'not a list' } },
    }),
  ).toEqual(false);
});

test('an error in the spec can have the payload of makeError()', async () => {
  const app = impress();
  app.use(before({ csrf: false }));
  app.get('/api/code', {}, () => {
    throw makeError(403, 'No token', { code: 'csrf_token' });
  });
  app.use(errorHandler({ onError: () => {} }));
  const client = await createTestClient(app, { retryOn: () => () => false });

  const { jsonData } = await client.get<any>('/api/code');
  const { Problem } = toOpenAPISpec(app).components.schemas;

  expect(jsonData.code).toEqual('csrf_token');
  // The generated type only has other fields when the schema says so
  expect(Problem.additionalProperties).toEqual(true);
  expect(new Ajv().validate(Problem, jsonData)).toEqual(true);
});

test('toOpenAPISpec expands optional path parameters into valid paths', () => {
  const api = createRouter();

  api.get('/users{/:id}', {}, () => 200);
  api.get('/posts/:category{/:id}', {}, () => 200);
  api.post('/optional{/:version}/data', {}, () => 200);

  const app = createRouter();
  app.use('/api', api);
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

  const app = createRouter();
  app.use('/api', api);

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
  const app = createRouter();
  const api = createRouter();
  api.get('/f/:file.:ext', {}, (req) => [200, req.params]);
  api.get('/w/*path', {}, (req) => [200, req.params]);
  api.get('/n/:fjør/x', {}, (req) => [200, req.params]);
  app.use('/', api);

  const client = await createTestClient(app);

  expect((await client.get('/f/notes.txt')).jsonData).toEqual({
    file: 'notes',
    ext: 'txt',
  });
  expect((await client.get('/w/a/b')).jsonData).toEqual({ path: ['a', 'b'] });
  expect((await client.get('/n/fjell/x')).jsonData).toEqual({ fjør: 'fjell' });
});

test('toOpenAPISpec uses params schema for path parameters', () => {
  const app = createRouter();

  const router = createRouter();
  router.get(
    '/posts/:id/:slug',
    { params: type({ id: 'string.uuid' }) },
    /* v8 ignore next -- @preserve */
    () => 200,
  );

  app.use('/api', router);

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

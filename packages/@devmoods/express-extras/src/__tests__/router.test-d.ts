import { type Request, type RequestHandler } from '../http/types.js';
import { route } from '../middleware.js';
import { createRouter, type ExtractParams } from '../router.js';
import { createDocsRouter } from '../routes.js';

const router = createRouter();
const middleware: RequestHandler = (req, res, next) => next();

test('use() accepts createDocsRouter()', () => {
  const docs = createDocsRouter(createRouter());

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

test('use() accepts handlers with different types in one call', () => {
  type Params = Request['params'];
  const bodyA = {} as RequestHandler<Params, any, { a: string }>;
  const bodyB = {} as RequestHandler<Params, any, { b: string }>;
  const responseA = {} as RequestHandler<Params, { a: string }>;
  const responseB = {} as RequestHandler<Params, { b: string }>;

  router.use(bodyA, bodyB);
  router.use('/path', bodyA, bodyB);
  router.use(responseA, responseB);
  router.use('/path', responseA, responseB);
  router.use(
    route<{ a: string }>(() => 200),
    route<{ b: string }>(() => 200),
  );
  router.use(
    '/path',
    route<{ a: string }, { page: string }, { a: string }, 'a'>(() => 200),
    route<{ b: string }, { limit: string }, { b: string }, 'b'>(() => 200),
  );
});

test('use() accepts plain middleware and routers', () => {
  router.use(middleware, middleware);
  router.use('/path', middleware, createRouter());
  router.use('/path', createRouter());
  router.use(middleware, createRouter());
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
  router.use('/path', {});
});

test('ExtractParams reads params, wildcards and optional parts', () => {
  router.get('/users{/:id}/delete', {}, (req) => {
    expectTypeOf(req.params).toEqualTypeOf<{ id?: string }>();

    return 200;
  });
  router.get('/files/:file{.:ext}', {}, (req) => {
    expectTypeOf(req.params).toEqualTypeOf<{ file: string; ext?: string }>();

    return 200;
  });
  router.get('/a/:a{/:b{/:c}}/:d', {}, (req) => {
    expectTypeOf(req.params).toEqualTypeOf<{
      a: string;
      b?: string;
      c?: string;
      d: string;
    }>();

    return 200;
  });
  router.get('/assets/*path', {}, (req) => {
    expectTypeOf(req.params).toEqualTypeOf<{ path: string[] }>();

    return 200;
  });
  router.get('/u/:id/*rest/edit{/*more}', {}, (req) => {
    expectTypeOf(req.params).toEqualTypeOf<{
      id: string;
      rest: string[];
      more?: string[];
    }>();

    return 200;
  });
});

test('ExtractParams reads wildcard names', () => {
  // Express throws on a * with no name.
  expectTypeOf<ExtractParams<'/files/*.js'>>().toEqualTypeOf<{}>();
  expectTypeOf<ExtractParams<'/*'>>().toEqualTypeOf<{}>();
  expectTypeOf<ExtractParams<'/*"my-path"/x'>>().toEqualTypeOf<{
    'my-path': string[];
  }>();
  expectTypeOf<ExtractParams<'/*"my.path".js'>>().toEqualTypeOf<{
    'my.path': string[];
  }>();
  expectTypeOf<ExtractParams<'/*path.js'>>().toEqualTypeOf<{
    path: string[];
  }>();
  expectTypeOf<ExtractParams<'/q/:"user-id"'>>().toEqualTypeOf<{
    'user-id': string;
  }>();
});

test('ExtractParams ends a name at a character that is not in a name', () => {
  expectTypeOf<ExtractParams<'/:file.:ext'>>().toEqualTypeOf<{
    file: string;
    ext: string;
  }>();
  expectTypeOf<ExtractParams<'/:from-:to'>>().toEqualTypeOf<{
    from: string;
    to: string;
  }>();
  expectTypeOf<ExtractParams<'/:a:b'>>().toEqualTypeOf<{
    a: string;
    b: string;
  }>();
  expectTypeOf<ExtractParams<'/:id*rest'>>().toEqualTypeOf<{
    id: string;
    rest: string[];
  }>();
  expectTypeOf<ExtractParams<'/:user_id$/:n2'>>().toEqualTypeOf<{
    user_id$: string;
    n2: string;
  }>();
  expectTypeOf<ExtractParams<'/:"a.b".:c'>>().toEqualTypeOf<{
    'a.b': string;
    c: string;
  }>();
  expectTypeOf<ExtractParams<'/:sted'>>().toEqualTypeOf<{ sted: string }>();
  expectTypeOf<ExtractParams<'/:fjør/x'>>().toEqualTypeOf<{ fjør: string }>();
  // Express throws on a : with no name.
  expectTypeOf<ExtractParams<'/:/x'>>().toEqualTypeOf<{}>();
});

test('route() params are string | string[] unless typed', () => {
  route((req) => {
    expectTypeOf(req.params).toEqualTypeOf<Request['params']>();
    expectTypeOf(req.params.x).toEqualTypeOf<string | string[]>();

    return 200;
  });
  route<unknown, {}, {}, 'id'>((req) => {
    expectTypeOf(req.params).toEqualTypeOf<{ id: string }>();

    return 200;
  });
  route<unknown, {}, {}, 'userId' | 'id'>((req) => {
    expectTypeOf(req.params).toEqualTypeOf<{ userId: string; id: string }>();

    return 200;
  });
  route<unknown, {}, {}, { id: string; path: string[] }>((req) => {
    expectTypeOf(req.params).toEqualTypeOf<{ id: string; path: string[] }>();

    return 200;
  });
  // @ts-expect-error a param is a string or a list of strings
  route<unknown, {}, {}, { id: number }>(() => 200);

  const app = createRouter();
  app.get('/files/*path', (req) => {
    expectTypeOf(req.params).toEqualTypeOf<{ path: string[] }>();

    return 200;
  });
  createRouter().use(route(() => 200));
});

test('TypedRouter handler params match Express', () => {
  router.get('/users/:id', {}, (req) => {
    expectTypeOf(req.params.id).toEqualTypeOf<string>();

    return 200;
  });
  router.get('/files/*path', {}, (req) => {
    expectTypeOf(req.params.path).toEqualTypeOf<string[]>();

    return 200;
  });
  router.get('/files/:file.:ext', {}, (req) => {
    expectTypeOf(req.params).toEqualTypeOf<{ file: string; ext: string }>();

    return 200;
  });
  router.use('/:id', (req, _res, next) => {
    expectTypeOf(req.params).toEqualTypeOf<Request['params']>();

    next();
  });
});

test('ExtractParams skips escaped characters', () => {
  expectTypeOf<ExtractParams<'/x\\*y/:id'>>().toEqualTypeOf<{
    id: string;
  }>();
  expectTypeOf<ExtractParams<'/a\\:b/:id/\\*'>>().toEqualTypeOf<{
    id: string;
  }>();
  expectTypeOf<ExtractParams<'/files\\{:id\\}'>>().toEqualTypeOf<{
    id: string;
  }>();
});

test('ExtractParams of a plain string has no params', () => {
  expectTypeOf<ExtractParams<string>>().toEqualTypeOf<{}>();
});

test('ExtractParams of a static path has no params', () => {
  expectTypeOf<ExtractParams<'/'>>().toEqualTypeOf<{}>();
  expectTypeOf<ExtractParams<'/users/me'>>().toEqualTypeOf<{}>();
  expectTypeOf<ExtractParams<''>>().toEqualTypeOf<{}>();

  router.get('/health', {}, (req) => {
    expectTypeOf(req.params).toEqualTypeOf<{}>();

    // @ts-expect-error a static path has no params
    void req.params.id;
    return 200;
  });
});

test('TypedRouter handlers only have the params of their path', () => {
  router.get('/users/:id', {}, (req) => {
    // @ts-expect-error not in the path
    void req.params.userId;
    return 200;
  });
  router.get('/users{/:id}', {}, (req) => {
    // @ts-expect-error an optional param can be undefined
    const id: string = req.params.id;
    void id;
    return 200;
  });
  router.get('/files/*path', {}, (req) => {
    // @ts-expect-error a wildcard is a list of segments
    const path: string = req.params.path;
    void path;
    return 200;
  });
});

test('a router mounted on a path only has the params of its own paths', () => {
  const posts = createRouter();
  posts.get('/:postId', {}, (req) => {
    // The params of the mount path are there at run time, but not in the
    // type, since a router can be mounted on more than one path.
    expectTypeOf(req.params).toEqualTypeOf<{ postId: string }>();

    // @ts-expect-error from the mount path
    void req.params.userId;
    return 200;
  });

  const users = createRouter();
  users.use('/:userId/posts', posts);
  router.use('/users', users);
  router.use('/users/:userId/posts', middleware, posts);

  expectTypeOf(router.use('/users', users)).toEqualTypeOf(router);
});

import express from 'express';

import { errorHandler } from '../errors.js';
import { createExpressServer } from '../listen.js';
import {
  after,
  before,
  route,
  useCspNonce,
  withTransaction,
  type BeforeMiddlewareOptions,
} from '../middleware.js';
import { respond } from '../response.js';
import { createTestClient } from '../vitest/index.js';

test('middleware before()', async () => {
  const app = express();
  app.use(
    before({
      allowUnsafeInlineScripts: true,
      cspDirectives(defaults) {
        return {
          ...defaults,
          'script-src': defaults['script-src'].concat(['example.com']),
        };
      },
    }),
  );
  app.get(
    '/',
    route(() => 'Hello World!'),
  );
  app.get(
    '/text-plain',
    route<undefined, { limit: string | undefined }, string>((req) => {
      return respond(200, 'Hello World', {
        'Content-Type': 'text/plain',
        'X-Foo': 'bar',
        'X-Limit': `${parseInt(req.query.limit ?? '0')}`,
      });
    }),
  );
  app.post(
    '/',
    route<{ name: string }, {}, { fullName: string }>((req) => {
      return respond(201, { fullName: req.body.name });
    }),
  );

  app.get(
    '/test',
    route(() => {
      return [].map((item) => item);
    }),
  );

  app.use(after());

  const server = createExpressServer(app);
  const client = await createTestClient(server);

  // helmet()
  let response = await client.get('/');
  expect(response.status).toEqual(200);
  // expect(response.headers.get('content-security-policy')).toMatchInlineSnapshot(
  //  `"default-src 'self';base-uri 'self';connect-src 'self' ws: *.sentry.io *.ingest.sentry.io *.cdn-apple.com;font-src 'self' https: data:;form-action 'self';frame-ancestors 'self';img-src 'self' data: blob:;object-src 'none';script-src 'self' 'nonce-AAUAOzU09U3+sHLpJA0QDQ==' 'unsafe-inline' *.cdn-apple.com example.com;script-src-attr 'none';style-src 'self' https: 'unsafe-inline';upgrade-insecure-requests"`,
  // );

  // analyticsProxy()
  response = await client.get(`/analytics.js`);

  expect(response.headers.get('content-type')).toEqual('text/javascript');
  expect(response).toMatchResponse(200, '// no-op analytics proxy');

  response = await client.get('/text-plain');
  expect(response.headers.get('content-type')).toEqual(
    'text/plain; charset=utf-8',
  );
  expect(response).toMatchResponse(200, 'Hello World');

  response = await client.get('/not-found');
  expect(response.headers.get('content-type')).toEqual(
    'text/html; charset=utf-8',
  );
  expect(response).toMatchResponse(404);
});

test.each<BeforeMiddlewareOptions['csrf']>([true, false, {}])(
  'before() csrf(%s)',
  async (csrf) => {
    const app = createExpressServer(express());
    app.use(before({ cookies: false, csrf }));
    app.post(
      '/',
      route(() => {
        return 201;
      }),
    );
    app.use(after());
    app.use(errorHandler());

    const client = await createTestClient(app);
    const response = await client.post('/', {
      body: JSON.stringify({
        name: 'test',
      }),
    });

    if (csrf === true || typeof csrf === 'object') {
      expect(response).toMatchResponse(
        403,
        expect.objectContaining({
          detail: 'Missing CSRF cookie',
        }),
      );
    } else if (csrf === false) {
      expect(response).toMatchResponse(201);
    }
  },
);

test('before() useCspNonce', async () => {
  const app = createExpressServer(express());
  app.use(before());
  app.post(
    '/',
    route(() => {
      return respond(201, { nonce: useCspNonce() });
    }),
  );
  app.use(after());
  app.use(errorHandler());

  const client = await createTestClient(app);
  const response = await client.post<{ nonce: string }>('/', {
    body: JSON.stringify({
      name: 'test',
    }),
  });

  expect(response).toMatchResponse(201, {
    nonce: expect.any(String),
  });

  expect(response.headers.get('content-security-policy')).toContain(
    `nonce-${response.jsonData?.nonce}`,
  );
});

test.each([true, false])('before(urlencoded=%s)', async (urlencoded) => {
  const onBody = vi.fn();

  const app = createExpressServer(express());
  app.use(before({ urlencoded }));
  app.post(
    '/',
    route((req) => {
      const body = req.body;
      onBody(body);
      return respond(201, body);
    }),
  );
  app.use(after());
  app.use(errorHandler());

  const payload = { foo: 'bar' };

  const client = await createTestClient(app);
  const response = await client.post('/', {
    body: new URLSearchParams(payload).toString(),
    json: false,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
  });

  if (urlencoded) {
    expect(onBody).toHaveBeenCalledWith(payload);
    expect(response).toMatchResponse(201, payload);
  } else {
    expect(onBody).toHaveBeenCalledWith({});
    expect(response).toMatchResponse(201, {});
  }
});

test('middleware withTransaction commits successful requests and rolls back failed ones', async () => {
  const events: string[] = [];
  const app = express();
  app.use(before());
  app.post(
    '/',
    withTransaction({
      transaction: async (fn) => {
        events.push('begin');
        try {
          await fn();
          events.push('commit');
        } catch (error) {
          events.push('rollback');
          throw error;
        }
      },
    }),
    route((req) => {
      if (req.body.error) {
        throw new Error('test');
      }
      return respond(201, { id: '1' });
    }),
  );
  app.use(after());
  app.use(errorHandler());

  const client = await createTestClient(app);

  let response = await client.post('/');

  expect(response).toMatchResponse(201, { id: '1' });
  expect(events).toEqual(['begin', 'commit']);

  response = await client.post('/', {
    body: JSON.stringify({ error: true }),
  });

  expect(response).toMatchResponse(500, expect.any(Object));
  expect(events).toEqual(['begin', 'commit', 'begin', 'rollback']);
});

test.each([[[1, 2]], [[1, 2, 3]], [[200, 201]], [[200, { id: 1 }]]])(
  'route() sends array %j as a JSON body',
  async (body) => {
    const app = express();
    app.get(
      '/',
      route(() => body),
    );
    app.use(errorHandler());

    const client = await createTestClient(app);
    const response = await client.get('/');

    expect(response).toMatchResponse(200, body);
  },
);

test('route() respond() without a body sends an empty response', async () => {
  const app = express();
  app.get(
    '/',
    route(() => respond(204, undefined, { 'X-Foo': 'bar' })),
  );
  app.get(
    '/array',
    route(() => respond(201, [1, 2])),
  );
  app.use(errorHandler());

  const client = await createTestClient(app);

  let response = await client.get('/');
  expect(response.headers.get('x-foo')).toEqual('bar');
  expect(response).toMatchResponse(204);

  response = await client.get('/array');
  expect(response).toMatchResponse(201, [1, 2]);
});

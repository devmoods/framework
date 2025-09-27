import express from 'express';

import { errorHandler } from '../errors.js';
import { createExpressServer } from '../listen.js';
import { after, before, route, withTransaction } from '../middleware.js';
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
      return [
        200,
        'Hello World',
        {
          'Content-Type': 'text/plain',
          'X-Foo': 'bar',
          'X-Limit': `${parseInt(req.query.limit ?? '0')}`,
        },
      ];
    }),
  );
  app.post(
    '/',
    route<{ name: string }, {}, { fullName: string }>((req) => {
      return [201, { fullName: req.body.name }];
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
  await server.start();

  const client = await createTestClient(app);

  // helmet()
  let response = await client.get('/');
  expect(response.status).toEqual(200);
  // expect(response.headers.get('content-security-policy')).toMatchInlineSnapshot(
  //  `"default-src 'self';base-uri 'self';connect-src 'self' ws: *.sentry.io *.ingest.sentry.io *.cdn-apple.com;font-src 'self' https: data:;form-action 'self';frame-ancestors 'self';img-src 'self' data: blob:;object-src 'none';script-src 'self' 'nonce-AAUAOzU09U3+sHLpJA0QDQ==' 'unsafe-inline' *.cdn-apple.com example.com;script-src-attr 'none';style-src 'self' https: 'unsafe-inline';upgrade-insecure-requests"`,
  // );

  // analyticsProxy()
  response = await client.get(`/analytics.js`);
  expect(response.status).toEqual(200);
  expect(response.headers.get('content-type')).toEqual('text/javascript');
  expect(await response.text()).toEqual('// no-op analytics proxy');

  response = await client.get('/text-plain');
  expect(response.status).toEqual(200);
  expect(response.headers.get('content-type')).toEqual(
    'text/plain; charset=utf-8',
  );
  expect(await response.text()).toEqual('Hello World');

  response = await client.get('/not-found').catch((e) => e.response);
  expect(response.headers.get('content-type')).toEqual(
    'text/html; charset=utf-8',
  );
  expect(response.status).toEqual(404);
});

test('middleware withTransaction', async () => {
  const app = express();
  app.use(before());
  app.post(
    '/',
    withTransaction({
      transaction: (fn) => {
        return fn();
      },
    }),
    route((req) => {
      if (req.body.error) {
        throw new Error('test');
      }
      return [201, { id: '1' }];
    }),
  );
  app.use(after());
  app.use(errorHandler());

  const client = await createTestClient(app);

  let response = await client.post('/');

  expect(response).toMatchResponse(201, { id: '1' });

  response = await client
    .post('/', {
      body: JSON.stringify({ error: true }),
    })
    .catch((e) => e.response);

  expect(response).toMatchResponse(500, expect.any(Object));
});

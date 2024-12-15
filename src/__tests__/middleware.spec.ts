import express from 'express';

import { createExpressServer } from '../listen.js';
import { after, before, route } from '../middleware.js';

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

  // helmet()
  let response = await fetch(`http://127.0.0.1:${server.port}`);
  expect(response.status).toEqual(200);
  // expect(response.headers.get('content-security-policy')).toMatchInlineSnapshot(
  //  `"default-src 'self';base-uri 'self';connect-src 'self' ws: *.sentry.io *.ingest.sentry.io *.cdn-apple.com;font-src 'self' https: data:;form-action 'self';frame-ancestors 'self';img-src 'self' data: blob:;object-src 'none';script-src 'self' 'nonce-AAUAOzU09U3+sHLpJA0QDQ==' 'unsafe-inline' *.cdn-apple.com example.com;script-src-attr 'none';style-src 'self' https: 'unsafe-inline';upgrade-insecure-requests"`,
  // );

  // analyticsProxy()
  response = await fetch(`http://127.0.0.1:${server.port}/analytics.js`);
  expect(response.status).toEqual(200);
  expect(await response.text()).toEqual('// no-op analytics proxy');

  response = await fetch(`http://127.0.0.1:${server.port}/text-plain`);
  expect(response.status).toEqual(200);
  expect(await response.text()).toEqual('Hello World');

  response = await fetch(`http://127.0.0.1:${server.port}/not-found`, {});
  expect(response.status).toEqual(404);
});

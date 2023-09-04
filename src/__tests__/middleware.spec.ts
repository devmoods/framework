import express from 'express';
import { expect, test } from 'vitest';

import { createExpressServer } from '../listen.js';
import { after, before, route } from '../middleware.js';

test('middleware before()', async () => {
  const app = express();
  app.use(before({ allowUnsafeInlineScripts: true }));
  app.get(
    '/',
    route(() => 'Hello World!'),
  );
  app.get(
    '/text-plain',
    route(async () => {
      return [
        200,
        'Hello World',
        { 'Content-Type': 'text/plain', 'X-Foo': 'bar' },
      ];
    }),
  );
  app.use(after());

  const server = createExpressServer(app);
  await server.start();

  // helmet()
  let response = await fetch(`http://127.0.0.1:${server.port}`);
  expect(response.status).toEqual(200);
  expect(response.headers.get('content-security-policy')).toContain(
    'unsafe-inline',
  );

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

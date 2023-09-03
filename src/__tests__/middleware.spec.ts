import express from 'express';
import { expect, test } from 'vitest';

import { createExpressServer } from '../listen.js';
import { before, route } from '../middleware.js';

test('middleware before()', async () => {
  const app = express();
  app.use(before({ allowUnsafeInlineScripts: true }));
  app.get(
    '/',
    route(() => 'Hello World!'),
  );
  const server = createExpressServer(app);
  server.start();

  const response = await fetch(`http://127.0.0.1:${server.port}`);
  expect(response.status).toEqual(200);
  expect(response.headers.get('content-security-policy')).toContain(
    'unsafe-inline',
  );
});

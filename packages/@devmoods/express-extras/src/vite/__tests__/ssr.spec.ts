import * as path from 'node:path';

import express from 'express';

import { after, before } from '../../middleware.js';
import { createTestClient } from '../../vitest/index.js';
import { createSsrMiddleware } from '../ssr.js';

test.each([true, false])('createSsrMiddleware(%s)', async (useDevServer) => {
  const middleware = await createSsrMiddleware({
    root: path.join(process.cwd(), 'src', 'vite', '__tests__', 'fixtures'),
    getInitialData: async () => ({}),
    useDevServer,
  });

  const app = express();
  app.use(before());
  app.use(middleware);
  app.use(after());

  const { agent } = await createTestClient(app);
  const response = await agent.get('/').send();

  expect(response.text).toContain('Hello World');
});

test.each([true, false])('createSsrMiddleware(%s)', async (shouldRedirect) => {
  const middleware = await createSsrMiddleware({
    root: path.join(process.cwd(), 'src', 'vite', '__tests__', 'fixtures'),
    getInitialData: async () => ({
      shouldRedirect,
    }),
    useDevServer: false,
  });

  const app = express();
  app.use(before());
  app.use(middleware);
  app.use(after());

  const { agent } = await createTestClient(app);
  const response = await agent.get('/').send();

  if (shouldRedirect) {
    expect(response.status).toEqual(302);
    expect(response.text).toContain('Found');
  } else {
    expect(response.status).toEqual(200);
    expect(response.text).toContain('Hello World');
  }
});

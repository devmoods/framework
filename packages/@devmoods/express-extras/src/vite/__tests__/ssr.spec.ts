import * as path from 'node:path';

import type * as Vite from 'vite';

import express from 'express';

import { after, before } from '../../middleware.js';
import { createTestClient } from '../../vitest/index.js';
import { createSsrMiddleware, replaceSsrPlaceholders } from '../ssr.js';

vi.mock('vite', async (importOriginal) => {
  const vite = await importOriginal<typeof Vite>();
  return {
    ...vite,
    createServer: (config?: Vite.InlineConfig) =>
      vite.createServer({
        ...config,
        server: { ...config?.server, hmr: false },
      }),
  };
});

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

  const client = await createTestClient(app);
  const response = await client.get('/');

  expect(await response.text()).toContain('Hello World');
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

  const client = await createTestClient(app);
  const response = await client.get('/');

  if (shouldRedirect) {
    expect(response.status).toEqual(302);
  } else {
    expect(response.status).toEqual(200);
    expect(response.headers.get('content-type')).toEqual(
      'text/html; charset=utf-8',
    );
    expect(await response.text()).toContain('Hello World');
  }
});

test('createSsrMiddleware(getInitialData=undefined)', async () => {
  const middleware = await createSsrMiddleware({
    root: path.join(process.cwd(), 'src', 'vite', '__tests__', 'fixtures'),
    useDevServer: false,
  });

  const app = express();
  app.use(before());
  app.use(middleware);
  app.use(after());

  const client = await createTestClient(app);
  const response = await client.get('/');

  expect(response.status).toEqual(200);
  expect(response.headers.get('content-type')).toEqual(
    'text/html; charset=utf-8',
  );
  expect(await response.text()).toContain('Hello World');
});

test.each([true, false])(
  'createSsrMiddleware handles null context values (%s)',
  async (useDevServer) => {
    const middleware = await createSsrMiddleware({
      root: path.join(process.cwd(), 'src', 'vite', '__tests__', 'fixtures'),
      getInitialData: async () => ({ nullMetadata: true }),
      useDevServer,
    });

    const app = express();
    app.use(before());
    app.use(middleware);
    app.use(after());

    const client = await createTestClient(app);
    const response = await client.get('/');

    expect(response.status).toEqual(200);
    expect(await response.text()).toContain('<title></title>');
  },
);

test('replaceSsrPlaceholders()', () => {
  const template = `
    <html>
      <body>
        <h1>{{ greeting}} {{ name }}!</h1>
      </body>
    </html>
  `;
  const values = {
    greeting: 'Hello',
    name: null,
  };
  const result = replaceSsrPlaceholders(template, values);
  expect(result).toEqual(`
    <html>
      <body>
        <h1>Hello !</h1>
      </body>
    </html>
  `);
});

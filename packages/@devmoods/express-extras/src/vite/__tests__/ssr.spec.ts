import * as http from 'node:http';
import * as path from 'node:path';

import type * as Vite from 'vite';

import express from 'express';

import { after, before } from '../../middleware.js';
import { createTestClient } from '../../vitest/index.js';
import { createSsrMiddleware, replaceSsrPlaceholders } from '../ssr.js';

const viteMock = vi.hoisted(() => ({
  createServerConfigs: [] as Vite.InlineConfig[],
  version: undefined as string | undefined,
}));

vi.mock('vite', async (importOriginal) => {
  const vite = await importOriginal<typeof Vite>();
  return {
    ...vite,
    get version() {
      return viteMock.version ?? vite.version;
    },
    createServer: (config: Vite.InlineConfig) => {
      viteMock.createServerConfigs.push(config);
      return vite.createServer({
        ...config,
        server: { ...config.server, hmr: false, ws: false },
      });
    },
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

test.each([
  ['8.3.1', { ws: { server: expect.any(http.Server) } }],
  ['7.1.0', { hmr: { server: expect.any(http.Server) } }],
])(
  'createSsrMiddleware(server) runs HMR on the given server (vite %s)',
  async (version, expected) => {
    viteMock.version = version;
    try {
      await createSsrMiddleware({
        root: path.join(process.cwd(), 'src', 'vite', '__tests__', 'fixtures'),
        useDevServer: true,
        server: http.createServer(),
        hmr: true,
      });
    } finally {
      viteMock.version = undefined;
    }

    expect(viteMock.createServerConfigs.at(-1)?.server).toEqual({
      middlewareMode: true,
      ...expected,
    });
  },
);

test('createSsrMiddleware(hmr=true) without server uses Vite defaults', async () => {
  await createSsrMiddleware({
    root: path.join(process.cwd(), 'src', 'vite', '__tests__', 'fixtures'),
    useDevServer: true,
    hmr: true,
  });

  expect(viteMock.createServerConfigs.at(-1)?.server).toEqual({
    middlewareMode: true,
  });
});

test('createSsrMiddleware() skips HMR and dependency discovery under Vitest', async () => {
  await createSsrMiddleware({
    root: path.join(process.cwd(), 'src', 'vite', '__tests__', 'fixtures'),
    useDevServer: true,
    server: http.createServer(),
  });

  const config = viteMock.createServerConfigs.at(-1);
  expect(config?.server).toEqual({
    middlewareMode: true,
    hmr: false,
    ws: false,
  });
  expect(config?.optimizeDeps).toEqual({ noDiscovery: true });
});

test('createSsrMiddleware renders null context values as empty strings', async () => {
  const middleware = await createSsrMiddleware({
    root: path.join(process.cwd(), 'src', 'vite', '__tests__', 'fixtures'),
    getInitialData: async () => ({ nullTitle: true }),
    useDevServer: false,
  });

  const app = express();
  app.use(before());
  app.use(middleware);
  app.use(after());

  const client = await createTestClient(app);
  const response = await client.get('/');

  expect(response.status).toEqual(200);
  expect(await response.text()).toContain('<title></title>');
});

test('createSsrMiddleware puts Helmet link and script tags in the head', async () => {
  const middleware = await createSsrMiddleware({
    root: path.join(process.cwd(), 'src', 'vite', '__tests__', 'fixtures'),
    getInitialData: async () => ({ helmetTags: true }),
    useDevServer: false,
  });

  const app = express();
  app.use(before());
  app.use(middleware);
  app.use(after());

  const client = await createTestClient(app);
  const response = await client.get('/');
  const html = await response.text();

  expect(response.status).toEqual(200);
  expect(html).toContain('<title>Product</title>');
  expect(html).toContain(
    '<link rel="canonical" href="https://example.com/p/1"/>',
  );
  expect(html).toContain(
    '<script type="application/ld+json">{"@type":"Product"}</script>',
  );
  expect(html).not.toContain('{{');
});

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

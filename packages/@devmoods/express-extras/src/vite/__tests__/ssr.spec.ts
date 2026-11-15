import * as http from 'node:http';
import * as path from 'node:path';

import type * as Vite from 'vite';

import express from 'express';

import { getLogger } from '../../logger.js';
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

test.each([true, false])(
  'createSsrMiddleware(useDevServer=%s) does not fill in placeholders in user text',
  async (useDevServer) => {
    const userText =
      'X{{ ssr-fouc }}<meta http-equiv=refresh content=0;url=http://example.test/>{{ssr-js}}<script>{{ ssr-title }}';
    const initialData = { userText };
    const middleware = await createSsrMiddleware({
      root: path.join(process.cwd(), 'src', 'vite', '__tests__', 'fixtures'),
      getInitialData: async () => initialData,
      useDevServer,
    });

    const app = express();
    app.use(before());
    app.use(middleware);
    app.use(after());

    const client = await createTestClient(app);
    const response = await client.get('/');
    const html = await response.text();

    expect(response.status).toEqual(200);

    // The real placeholders are filled in, once each.
    expect(html.match(/<style id="fouc">/g)).toHaveLength(1);
    expect(html.match(/<title>The title<\/title>/g)).toHaveLength(1);

    // The user text in a text node and in an attribute is left as it was.
    const escaped =
      'X{{ ssr-fouc }}&lt;meta http-equiv=refresh content=0;url=http://example.test/&gt;{{ssr-js}}&lt;script&gt;{{ ssr-title }}';
    expect(html).toContain(`<p>${escaped}</p>`);
    expect(html).toContain(`value="${escaped}"`);

    // The inline data script still holds the data as it was. A filled in
    // placeholder or an added nonce would change it.
    const store = html.match(/window\.store = (".*?[^\\]")<\/script>/)?.[1];
    expect(JSON.parse(JSON.parse(store!))).toEqual(initialData);
  },
);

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
  const html = await response.text();
  expect(html).toContain('<head>');
  expect(html).toContain('<style id="fouc">');
  expect(html).not.toContain('{{');
  expect(html).not.toContain('null');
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

test('createSsrMiddleware warns once when the page has no placeholders', async () => {
  const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
  const middleware = await createSsrMiddleware({
    root: path.join(process.cwd(), 'src', 'vite', '__tests__', 'fixtures'),
    useDevServer: false,
  });

  const app = express();
  app.use(before());
  app.use(middleware);
  app.use(after());

  const client = await createTestClient(app);
  await client.get('/');
  await client.get('/');

  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith(
    expect.stringContaining('did not render options.placeholders'),
  );
});

test('createSsrMiddleware does not warn when the page has placeholders', async () => {
  const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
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
  await client.get('/');

  expect(warn).not.toHaveBeenCalled();
});

test('createSsrMiddleware uses the status returned by render()', async () => {
  const middleware = await createSsrMiddleware({
    root: path.join(process.cwd(), 'src', 'vite', '__tests__', 'fixtures'),
    getInitialData: async () => ({ notFound: true }),
    useDevServer: false,
  });

  const app = express();
  app.use(before());
  app.use(middleware);
  app.use(after());

  const client = await createTestClient(app);
  const response = await client.get('/');

  expect(response.status).toEqual(404);
  expect(response.headers.get('content-type')).toEqual(
    'text/html; charset=utf-8',
  );
  expect(await response.text()).toContain('Not Found');
});

test('replaceSsrPlaceholders()', () => {
  const template = `
    <html>
      <body>
        <h1>{{ greeting}} {{ name }}!</h1>
        <p>{{ unknown }}</p>
      </body>
    </html>
  `;
  const values = {
    greeting: 'Hello',
    name: null,
  };
  // oxlint-disable-next-line typescript/no-deprecated -- still public API
  const result = replaceSsrPlaceholders(template, values);
  expect(result).toEqual(`
    <html>
      <body>
        <h1>Hello !</h1>
        <p>{{ unknown }}</p>
      </body>
    </html>
  `);
});

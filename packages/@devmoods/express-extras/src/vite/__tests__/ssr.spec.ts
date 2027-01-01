import nodeFs from 'node:fs';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout } from 'node:timers/promises';

import type * as Vite from 'vite';

import { overrideConfig } from '@devmoods/config';

import { useRequestId } from '../../context.js';
import { errorHandler } from '../../errors.js';
import { type RequestHandler } from '../../http/types.js';
import { getLogger } from '../../logger.js';
import { after, before, route } from '../../middleware.js';
import { createRouter, type TypedRouter } from '../../router.js';
import { createTestClient } from '../../vitest/index.js';
import { createSsrMiddleware, replaceSsrPlaceholders } from '../ssr.js';

const viteMock = vi.hoisted(() => ({
  createServerConfigs: [] as Vite.InlineConfig[],
  version: undefined as string | undefined,
  onCreateServer: undefined as
    | ((
        config: Vite.InlineConfig,
        original: () => Promise<Vite.ViteDevServer>,
      ) => Promise<Vite.ViteDevServer>)
    | undefined,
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
      const original = () =>
        vite.createServer({
          ...config,
          server: { ...config.server, hmr: false, ws: false },
        });
      return viteMock.onCreateServer
        ? viteMock.onCreateServer(config, original)
        : original();
    },
  };
});

test.each([true, false])('createSsrMiddleware(%s)', async (useDevServer) => {
  const middleware = createSsrMiddleware({
    root: path.join(process.cwd(), 'src', 'vite', '__tests__', 'fixtures'),
    getInitialData: async () => ({}),
    useDevServer,
  });

  const app = createRouter();
  app.use(before());
  app.use(middleware);
  app.use(after());

  const client = await createTestClient(app);
  const response = await client.get('/');

  expect(await response.text()).toContain('Hello World');
});

test.each([true, false])('createSsrMiddleware(%s)', async (shouldRedirect) => {
  const middleware = createSsrMiddleware({
    root: path.join(process.cwd(), 'src', 'vite', '__tests__', 'fixtures'),
    getInitialData: async () => ({
      shouldRedirect,
    }),
    useDevServer: false,
  });

  const app = createRouter();
  app.use(before());
  app.use(middleware);
  app.use(after());

  const client = await createTestClient(app);
  const response = await client.get('/');

  if (shouldRedirect) {
    expect(response.status).toEqual(302);
    // The app gave no Location
    expect(response.headers.get('location')).toBeNull();
  } else {
    expect(response.status).toEqual(200);
    expect(response.headers.get('content-type')).toEqual(
      'text/html; charset=utf-8',
    );
    expect(await response.text()).toContain('Hello World');
  }
});

test('createSsrMiddleware(getInitialData=undefined)', async () => {
  const middleware = createSsrMiddleware({
    root: path.join(process.cwd(), 'src', 'vite', '__tests__', 'fixtures'),
    useDevServer: false,
  });

  const app = createRouter();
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
      const middleware = createSsrMiddleware({
        root: path.join(process.cwd(), 'src', 'vite', '__tests__', 'fixtures'),
        useDevServer: true,
        server: http.createServer(),
        hmr: true,
      });
      await middleware.start();
      await middleware.stop();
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
  const middleware = createSsrMiddleware({
    root: path.join(process.cwd(), 'src', 'vite', '__tests__', 'fixtures'),
    useDevServer: true,
    hmr: true,
  });
  await middleware.start();
  await middleware.stop();

  expect(viteMock.createServerConfigs.at(-1)?.server).toEqual({
    middlewareMode: true,
  });
});

test('createSsrMiddleware() skips HMR and dependency discovery under Vitest', async () => {
  const middleware = createSsrMiddleware({
    root: path.join(process.cwd(), 'src', 'vite', '__tests__', 'fixtures'),
    useDevServer: true,
    server: http.createServer(),
  });
  await middleware.start();
  await middleware.stop();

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
    const middleware = createSsrMiddleware({
      root: path.join(process.cwd(), 'src', 'vite', '__tests__', 'fixtures'),
      getInitialData: async () => initialData,
      useDevServer,
    });

    const app = createRouter();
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
  const middleware = createSsrMiddleware({
    root: path.join(process.cwd(), 'src', 'vite', '__tests__', 'fixtures'),
    getInitialData: async () => ({ nullTitle: true }),
    useDevServer: false,
  });

  const app = createRouter();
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
  const middleware = createSsrMiddleware({
    root: path.join(process.cwd(), 'src', 'vite', '__tests__', 'fixtures'),
    getInitialData: async () => ({ helmetTags: true }),
    useDevServer: false,
  });

  const app = createRouter();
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
  const middleware = createSsrMiddleware({
    root: path.join(process.cwd(), 'src', 'vite', '__tests__', 'fixtures'),
    useDevServer: false,
  });

  const app = createRouter();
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
  const middleware = createSsrMiddleware({
    root: path.join(process.cwd(), 'src', 'vite', '__tests__', 'fixtures'),
    getInitialData: async () => ({ helmetTags: true }),
    useDevServer: false,
  });

  const app = createRouter();
  app.use(before());
  app.use(middleware);
  app.use(after());

  const client = await createTestClient(app);
  await client.get('/');

  expect(warn).not.toHaveBeenCalled();
});

test('createSsrMiddleware uses the status returned by render()', async () => {
  const middleware = createSsrMiddleware({
    root: path.join(process.cwd(), 'src', 'vite', '__tests__', 'fixtures'),
    getInitialData: async () => ({ notFound: true }),
    useDevServer: false,
  });

  const app = createRouter();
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

describe('createSsrMiddleware with CSRF protection', () => {
  const cookieName = 'csrf-cookie';

  const createClient = async () => {
    const app = createRouter();
    app.use(
      before({
        csrf: {
          cookieName,
          sessionIdentifier: (req) => req.headers['authorization'] ?? '',
        },
      }),
    );
    app.post(
      '/w',
      route(() => [201, {}]),
    );
    app.use(
      createSsrMiddleware({
        root: path.join(process.cwd(), 'src', 'vite', '__tests__', 'fixtures'),
        useDevServer: true,
      }),
    );
    app.use(after());
    app.use(errorHandler());

    const client = await createTestClient(app);

    const getPage = async (authorization = '') => {
      const response = await client.get('/', {
        headers: { Authorization: authorization },
      });

      expect(response.status).toEqual(200);

      const html = await response.text();
      const token = html.match(/name="csrf-token" content="(\w+)"/)![1];
      const cookies = await client.cookieJar.getCookies(response.url);
      const cookie = decodeURIComponent(
        cookies.find((c) => c.key === cookieName)!.value,
      );

      expect(cookie.split('|')[0]).toEqual(token);

      return { token, cookie, url: response.url };
    };

    const post = (token: string, authorization = '') =>
      client.post('/w', {
        headers: { Authorization: authorization, 'X-CSRF-Token': token },
      });

    return { client, getPage, post };
  };

  test.each(['old', 'old|cookie', '|', ''])(
    'replaces an invalid cookie (%j)',
    async (invalidCookie) => {
      const { client, getPage, post } = await createClient();
      const { token, url } = await getPage();

      await client.cookieJar.setCookie(
        `${cookieName}=${invalidCookie}; Path=/; HttpOnly`,
        url,
      );

      // The check on unsafe methods does not accept the invalid cookie.
      await expect(post(token)).resolves.toMatchResponse(403);
      await expect(post('old')).resolves.toMatchResponse(403);
      await expect(post('')).resolves.toMatchResponse(403);

      const page = await getPage();

      expect(page.token).toMatch(/^[0-9a-f]{128}$/);
      expect(page.token).not.toEqual(token);
      await expect(post(page.token)).resolves.toMatchResponse(201);
      await expect(post(token)).resolves.toMatchResponse(403);
    },
  );

  test('replaces the cookie when the session identifier changes', async () => {
    const { getPage, post } = await createClient();
    const { token } = await getPage('user-1');

    await expect(post(token, 'user-1')).resolves.toMatchResponse(201);
    await expect(post(token, 'user-2')).resolves.toMatchResponse(403);

    const page = await getPage('user-2');

    expect(page.token).not.toEqual(token);
    await expect(post(page.token, 'user-2')).resolves.toMatchResponse(201);
  });

  test('keeps a valid cookie', async () => {
    const { getPage, post } = await createClient();
    const first = await getPage();
    const second = await getPage();

    expect(second.cookie).toEqual(first.cookie);
    await expect(post(first.token)).resolves.toMatchResponse(201);
  });
});

test('createSsrMiddleware with the fetch-metadata CSRF strategy needs no CSRF_SECRET', async () => {
  const resetConfig = overrideConfig({ CSRF_SECRET: '' });
  try {
    const app = createRouter();
    app.use(before({ csrf: { strategy: 'fetch-metadata' } }));
    app.use(
      createSsrMiddleware({
        root: path.join(process.cwd(), 'src', 'vite', '__tests__', 'fixtures'),
        useDevServer: true,
      }),
    );
    app.use(after());
    app.use(errorHandler());
    const client = await createTestClient(app);

    const response = await client.get('/');

    expect(response.status).toEqual(200);
    expect(await response.text()).toContain(
      '<meta name="csrf-token" content=""/>',
    );
    expect(
      response.headers.getSetCookie().filter((c) => c.includes('csrf')),
    ).toEqual([]);
  } finally {
    resetConfig();
  }
});

test('createSsrMiddleware forwards Set-Cookie on redirect responses and uses optional chaining in fouc script', async () => {
  const middleware = createSsrMiddleware({
    root: path.join('src', 'vite', '__tests__', 'fixtures'),
    getInitialData: async (req) =>
      new URL(req.url).pathname === '/redirect'
        ? {
            shouldRedirect: true,
            redirectLocation: '/login',
            redirectCookie: 'flash=1; Path=/',
          }
        : { helmetTags: true },
    useDevServer: false,
  });

  const app = createRouter();
  app.use(before());
  app.use(middleware);
  app.use(after());

  const client = await createTestClient(app);
  const redirectRes = await client.get('/redirect');

  expect(redirectRes.status).toBe(302);
  expect(redirectRes.headers.get('location')).toBe('/login');
  expect(redirectRes.headers.getSetCookie()).toContain('flash=1; Path=/');

  const html = await (await client.get('/')).text();

  expect(html).toContain("document.getElementById('fouc')?.remove()");
});

describe('createSsrMiddleware when render() returns a Response', () => {
  const root = path.join('src', 'vite', '__tests__', 'fixtures');

  const createClient = async (
    response: string,
    useDevServer = false,
    setup: (app: TypedRouter) => void = () => {},
  ) => {
    const app = createRouter();
    app.use(before());
    setup(app);
    app.use(
      createSsrMiddleware({
        root,
        getInitialData: async () => ({ response }),
        useDevServer,
      }),
    );
    app.use(after());
    app.use(errorHandler());
    return createTestClient(app);
  };

  test('streams the page, with its status and headers', async () => {
    const client = await createClient('stream', false, (app) => {
      app.get(
        '/api/hello',
        route(() => ({ hello: 'world' })),
      );
    });

    const response = await client.get('/', { json: false });

    expect(response.status).toEqual(201);
    expect(response.headers.get('x-page')).toEqual('1');
    expect(response.headers.get('content-type')).toEqual(
      'text/html; charset=utf-8',
    );

    const html = await response.text();

    expect(html).toContain('<pre id="api">{"hello":"world"}</pre>');
    expect(
      JSON.parse(html.match(/<pre id="assets">(.*?)<\/pre>/)![1]!),
    ).toEqual({
      scripts: ['/assets/index-BwXzNo1N.js'],
      modulePreloads: ['/assets/index-BwXzNo1N.js'],
      styles: ['/assets/index-CAmYUTQo.css'],
    });
  });

  test('options.fetch() calls the app in the process, as the same visitor', async () => {
    const seen: Record<string, unknown>[] = [];
    let pageRequestId: string | undefined;
    const client = await createClient('stream', false, (app) => {
      app.use((req, res, next) => {
        if (req.path === '/') {
          pageRequestId = useRequestId();
        }
        next();
      });
      app.get(
        '/api/hello',
        route((req) => {
          seen.push({
            requestId: useRequestId(),
            ip: req.ip,
            url: req.originalUrl,
            host: req.get('host'),
          });
          return { ok: true };
        }),
      );
    });

    const response = await client.get('/', { json: false });

    expect(await response.text()).toContain('{"ok":true}');

    // The app's fetch is made once
    await client.get('/', { json: false });

    expect(seen).toHaveLength(4);
    expect(seen.slice(2)).toEqual([
      {
        requestId: pageRequestId,
        ip: '127.0.0.1',
        url: '/api/hello',
        host: 'localhost',
      },
      {
        requestId: pageRequestId,
        ip: '127.0.0.1',
        url: '/api/hello',
        host: 'localhost',
      },
    ]);
  });

  test('sends a redirect with no body, and every Set-Cookie', async () => {
    const client = await createClient('redirect');

    const response = await client.get('/');

    expect(response.status).toEqual(303);
    expect(response.headers.get('location')).toEqual('/next');
    expect(response.headers.getSetCookie()).toEqual(
      expect.arrayContaining(['a=1; Path=/', 'b=2; Path=/']),
    );
  });

  test('cuts the response when the page stream fails', async () => {
    const error = vi.spyOn(getLogger(), 'error').mockReturnValue(undefined);
    const client = await createClient('broken');

    const response = await client.get('/', { json: false });

    expect(response.status).toEqual(200);
    await expect(response.text()).rejects.toThrow();
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'the page broke' }),
      'The response stream failed',
    );
  });

  test('stops the page stream when the browser goes away', async () => {
    const error = vi.spyOn(getLogger(), 'error');
    const cancelled = Promise.withResolvers<void>();
    (globalThis as any).endlessCancelled = cancelled.resolve;
    try {
      const client = await createClient('endless');

      const response = await client.get('/', { json: false });
      const reader = response.body!.getReader();
      await reader.read();
      await reader.cancel();

      await cancelled.promise;

      expect(error).not.toHaveBeenCalled();
    } finally {
      delete (globalThis as any).endlessCancelled;
    }
  });

  test('gives the dev server entry and the CSS that the server modules import', async () => {
    const client = await createClient('assets', true);

    const response = await client.get('/');

    await expect(response).toMatchResponse(200, {
      scripts: ['/src/entry-client.tsx'],
      modulePreloads: [],
      styles: ['/src/style.css'],
    });
  });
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

describe('the production build', () => {
  const REVALIDATED = 'public, max-age=0';
  const IMMUTABLE = 'public, max-age=31536000, immutable';
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'ssr-cache-'));
    const clientDir = path.join(root, 'dist', 'client');
    const manifest: Vite.Manifest = {
      'src/entry-client.tsx': {
        file: 'assets/index-CaLz5gig.js',
        css: ['assets/index-ZoK--bcs.css'],
        assets: ['assets/hero-D3adB_ef.png'],
      },
      'src/admin.ts': { file: 'assets/app-settings.js' },
    };
    const files = {
      '.vite/manifest.json': JSON.stringify(manifest),
      'assets/index-CaLz5gig.js': 'js',
      'assets/index-ZoK--bcs.css': 'css',
      'assets/hero-D3adB_ef.png': 'png',
      'assets/app-settings.js': 'no hash in the name',
      'assets/photo-Ab12Cd34.png': 'from public/, not in the manifest',
      'favicon.svg': 'svg',
    };

    for (const [name, content] of Object.entries(files)) {
      const file = path.join(clientDir, name);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, content);
    }
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true });
  });

  function createClient(...middleware: RequestHandler[]) {
    const app = createRouter();
    app.use(before({ cookies: false }));
    app.use(...middleware, createSsrMiddleware({ root, useDevServer: false }));
    app.use(after(), errorHandler());
    return createTestClient(app);
  }

  test('retries a missing entry and keeps the render export live', async () => {
    const client = await createClient();
    const missing = await client.get('/');

    expect(missing.status).toBe(500);

    const server = path.join(root, 'dist/server');
    await fs.mkdir(server);
    await fs.writeFile(
      path.join(server, 'entry-server.js'),
      `
        export let render = async () => {
          render = async (req) => new Response(new URL(req.url).pathname);
          return new Response(null, { status: 204 });
        };
      `,
    );

    const first = await client.get('/');
    const second = await client.get('/next', { json: false });

    expect(first.status).toBe(204);
    expect(await second.text()).toBe('/next');
  });

  test('start() logs an entry it can not load, and the app still serves files', async () => {
    const logError = vi.spyOn(getLogger(), 'error');
    const middleware = createSsrMiddleware({ root, useDevServer: false });
    await middleware.start();

    expect(logError).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: expect.stringContaining('entry-server.js'),
      }),
      'SSR: could not load dist/server/entry-server.js at start',
    );

    const app = createRouter();
    app.use(before({ cookies: false }), middleware, after(), errorHandler());
    const client = await createTestClient(app);
    const file = await client.get('/favicon.svg');
    const page = await client.get('/');

    expect(file.status).toBe(200);
    expect(page.status).toBe(500);
  });

  // `send` reads the files with `createReadStream()`
  function mockRead(read: (stream: Readable) => Promise<void>) {
    vi.spyOn(nodeFs, 'createReadStream').mockImplementation(() => {
      const stream = new Readable({ read() {} });
      read(stream).catch((error: Error) => stream.destroy(error));
      return stream as nodeFs.ReadStream;
    });
  }

  test.each([
    ['/assets/index-CaLz5gig.js', IMMUTABLE],
    ['/assets/index-ZoK--bcs.css', IMMUTABLE],
    ['/assets/hero-D3adB_ef.png', IMMUTABLE],
    ['/assets/app-settings.js', REVALIDATED],
    ['/assets/photo-Ab12Cd34.png', REVALIDATED],
    ['/favicon.svg', REVALIDATED],
  ])('%s gets %s', async (url, expected) => {
    const client = await createClient();

    const response = await client.get(url);

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe(expected);
    expect(response.headers.get('etag')).not.toBeNull();
  });

  test('a response that sets a cookie is not kept', async () => {
    const client = await createClient((req, res, next) => {
      res.cookie('aid', '1');
      next();
    });

    const response = await client.get('/assets/index-CaLz5gig.js');

    expect(response.headers.getSetCookie()).toHaveLength(1);
    expect(response.headers.get('cache-control')).toBe(REVALIDATED);
  });

  test('a Cache-Control that the app has set is kept', async () => {
    const client = await createClient((req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      next();
    });

    const response = await client.get('/assets/index-CaLz5gig.js');

    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  test.each([
    [412, { 'If-Match': '"x"' }],
    [416, { Range: 'bytes=99999999-' }],
  ])('a %i for a hashed file is not kept', async (status, headers) => {
    const client = await createClient();

    const response = await client.get('/assets/index-CaLz5gig.js', {
      headers,
    });

    expect(response.status).toBe(status);
    expect(response.headers.get('cache-control')).toBe(REVALIDATED);
  });

  test('an error for a hashed file keeps the Cache-Control of the app', async () => {
    const client = await createClient((req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      next();
    });

    const response = await client.get('/assets/index-CaLz5gig.js', {
      headers: { 'If-Match': '"x"' },
    });

    expect(response.status).toBe(412);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  test('a file that can not be read is not kept', async () => {
    mockRead(() => Promise.reject(new Error('read failed')));
    const client = await createClient();

    const response = await client.get('/assets/index-CaLz5gig.js');

    expect(response.status).toBe(500);
    expect(response.headers.get('cache-control')).toBe(REVALIDATED);
  });

  test('a read that fails after the headers are sent gives the error of the read', async () => {
    mockRead(async (stream) => {
      stream.push('j');
      // The first chunk, and the headers with it, are sent before this
      await setTimeout(20);
      throw new Error('read failed');
    });
    const errors: unknown[] = [];
    const app = createRouter();
    app.use(before({ cookies: false }));
    app.use(createSsrMiddleware({ root, useDevServer: false }));
    app.use(errorHandler({ onError: (error) => errors.push(error) }));
    await using client = await createTestClient(http.createServer(app));

    await expect(
      client.get('/assets/index-CaLz5gig.js').then((r) => r.text()),
    ).rejects.toThrow();

    expect(errors).toEqual([
      expect.objectContaining({ message: 'read failed' }),
    ]);
  });
});

describe('createSsrMiddleware lifecycle', () => {
  const root = path.join(process.cwd(), 'src', 'vite', '__tests__', 'fixtures');

  afterEach(() => {
    viteMock.onCreateServer = undefined;
  });

  test('reuses the production entry until stop()', async () => {
    const middleware = createSsrMiddleware({ root, useDevServer: false });
    const app = createRouter();
    app.use(before(), middleware, after(), errorHandler());
    const client = await createTestClient(app);
    await client.get('/');

    const entry = path.join(root, 'dist/server/entry-server.js');
    const load = vi.fn(() => ({ render: () => new Response(null) }));
    vi.doMock(entry, load);
    try {
      await client.get('/');

      expect(load).not.toHaveBeenCalled();

      await middleware.stop();
      await client.get('/');

      expect(load).toHaveBeenCalledOnce();
    } finally {
      vi.doUnmock(entry);
      await middleware.stop();
    }
  });

  test('start() loads the production entry, so the first page does not wait for it', async () => {
    const entry = path.join(root, 'dist/server/entry-server.js');
    const load = vi.fn(() => ({ render: () => new Response('the page') }));
    vi.doMock(entry, load);
    const middleware = createSsrMiddleware({ root, useDevServer: false });

    try {
      await middleware.start();

      expect(load).toHaveBeenCalledOnce();

      const app = createRouter();
      app.use(before(), middleware, after(), errorHandler());
      const client = await createTestClient(app);
      const response = await client.get('/', { json: false });

      expect(await response.text()).toBe('the page');
      expect(load).toHaveBeenCalledOnce();
    } finally {
      vi.doUnmock(entry);
      await middleware.stop();
    }
  });

  test('stop() while start() loads the production entry aborts startup', async () => {
    const entry = path.join(root, 'dist/server/entry-server.js');
    const loading = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    vi.doMock(entry, async () => {
      loading.resolve();
      await gate.promise;
      return { render: () => new Response(null) };
    });
    const middleware = createSsrMiddleware({ root, useDevServer: false });

    try {
      const startPromise = middleware.start();
      await loading.promise;
      const stopPromise = middleware.stop();
      gate.resolve();

      await expect(startPromise).rejects.toThrow(
        'SSR middleware was stopped during startup',
      );

      await stopPromise;
    } finally {
      vi.doUnmock(entry);
    }
  });

  test('does no I/O or Vite startup on creation', async () => {
    const beforeCount = viteMock.createServerConfigs.length;

    // Missing root would throw immediately if it read manifest.json eagerly.
    const prod = createSsrMiddleware({
      root: path.join(root, 'does-not-exist'),
      useDevServer: false,
    });
    const dev = createSsrMiddleware({ root, useDevServer: true });

    expect(viteMock.createServerConfigs.length).toBe(beforeCount);

    // stop() before start() is a no-op.
    await prod.stop();
    await dev.stop();
  });

  test('start() initializes once for concurrent and repeated calls, and stop() closes Vite', async () => {
    let closeCalls = 0;
    let createCalls = 0;
    viteMock.onCreateServer = async (_config, original) => {
      createCalls++;
      const devServer = await original();
      const origClose = devServer.close.bind(devServer);
      devServer.close = async () => {
        closeCalls++;
        return origClose();
      };
      return devServer;
    };

    const middleware = createSsrMiddleware({ root, useDevServer: true });
    await Promise.all([middleware.start(), middleware.start()]);
    await middleware.start();

    expect(createCalls).toBe(1);

    const app = createRouter();
    app.use(before());
    app.use(middleware);
    app.use(after());
    const client = await createTestClient(app);

    expect(await (await client.get('/')).text()).toContain('Hello World');

    await middleware.stop();
    await middleware.stop();

    expect(closeCalls).toBe(1);

    // Can be started again after stop().
    await middleware.start();

    expect(createCalls).toBe(2);

    await middleware.stop();

    expect(closeCalls).toBe(2);
  });

  test('concurrent first requests share a single initialization', async () => {
    let createCalls = 0;
    viteMock.onCreateServer = async (_config, original) => {
      createCalls++;
      return original();
    };

    const middleware = createSsrMiddleware({ root, useDevServer: true });
    const app = createRouter();
    app.use(before());
    app.use(middleware);
    app.use(after());
    const client = await createTestClient(app);

    const [first, second] = await Promise.all([
      client.get('/'),
      client.get('/'),
    ]);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(createCalls).toBe(1);

    await middleware.stop();
  });

  test('a failed initialization is cleared so a retry works, and requests pass errors to errorHandler', async () => {
    let failNext = true;
    viteMock.onCreateServer = async (_config, original) => {
      if (failNext) {
        failNext = false;
        throw new Error('vite failed');
      }
      return original();
    };

    const middleware = createSsrMiddleware({ root, useDevServer: true });
    const app = createRouter();
    app.use(before());
    app.use(middleware);
    app.use(errorHandler());
    const client = await createTestClient(app);

    const failed = await client.get('/');

    expect(failed.status).toBe(500);

    const recovered = await client.get('/');

    expect(recovered.status).toBe(200);
    expect(await recovered.text()).toContain('Hello World');

    await middleware.stop();
  });

  test('stop() while dev startup is in flight closes Vite once it resolves', async () => {
    const gate = Promise.withResolvers<void>();
    let closeCalls = 0;
    viteMock.onCreateServer = async (_config, original) => {
      await gate.promise;
      const devServer = await original();
      const origClose = devServer.close.bind(devServer);
      devServer.close = async () => {
        closeCalls++;
        return origClose();
      };
      return devServer;
    };

    const middleware = createSsrMiddleware({ root, useDevServer: true });
    const startPromise = middleware.start();
    const stopPromise = middleware.stop();
    gate.resolve();

    await expect(startPromise).rejects.toThrow(
      'SSR middleware was stopped during startup',
    );

    await stopPromise;

    expect(closeCalls).toBe(1);
  });

  test('stop() while production manifest load is in flight aborts startup', async () => {
    const middleware = createSsrMiddleware({ root, useDevServer: false });
    const startPromise = middleware.start();
    const stopPromise = middleware.stop();

    await expect(startPromise).rejects.toThrow(
      'SSR middleware was stopped during startup',
    );

    await stopPromise;
  });

  test('reads config.VITE_USE_DEV_SERVER when useDevServer is omitted', async () => {
    const reset = overrideConfig({ VITE_USE_DEV_SERVER: false });
    try {
      const middleware = createSsrMiddleware({ root });
      await middleware.start();
      await middleware.stop();
    } finally {
      reset();
    }
  });
});

import { once } from 'node:events';
import * as http from 'node:http';
import { type AddressInfo } from 'node:net';
import * as querystring from 'node:querystring';

import { loadConfig, overrideConfig, resetConfig } from '@devmoods/config';
import { metrics } from '@devmoods/observability';
import { CommitHookError } from '@devmoods/postgres';

import { createAuth, MemoryTokenStorage } from '../auth.js';
import { config } from '../config.js';
import { useAnonymousSession, useRequestId } from '../context.js';
import { errorHandler } from '../errors.js';
import { type RequestHandler } from '../http/types.js';
import { createExpressServer } from '../listen.js';
import { createLoggerFactory, getLogger } from '../logger.js';
import {
  after,
  before,
  notFound,
  route,
  useCspNonce,
  withTransaction,
  type BeforeMiddlewareOptions,
} from '../middleware.js';
import { createRouter } from '../router.js';
import { createTestClient } from '../vitest/index.js';

vi.mock(import('node:querystring'), async (importOriginal) => {
  const original = await importOriginal();
  return { ...original, unescape: vi.fn(original.unescape) };
});

// Enable the lines these tests spy on, without writing them to stdout.
const logs = createLoggerFactory({ level: 'debug', outputs: [] });
aroundEach((run) => logs.run(run));

test('middleware before()', async () => {
  const app = createRouter();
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
  const client = await createTestClient(server);

  // helmet()
  let response = await client.get('/');

  expect(response.status).toEqual(200);
  expect(response.headers.get('content-security-policy')).toEqual(
    "default-src 'self';base-uri 'self';font-src 'self' https: data:;form-action 'self';frame-ancestors 'self';img-src 'self' data: blob:;object-src 'none';script-src 'self' 'unsafe-inline' example.com;script-src-attr 'none';style-src 'self' https: 'unsafe-inline';upgrade-insecure-requests;connect-src 'self' ws: *.sentry.io *.ingest.sentry.io",
  );

  // No analyticsScript, so no /analytics.js
  response = await client.get(`/analytics.js`);

  await expect(response).toMatchResponse(404);

  response = await client.get('/text-plain');

  expect(response.headers.get('content-type')).toEqual(
    'text/plain; charset=utf-8',
  );
  await expect(response).toMatchResponse(200, 'Hello World');

  response = await client.get('/not-found');

  expect(response.headers.get('content-type')).toEqual(
    'text/html; charset=utf-8',
  );
  await expect(response).toMatchResponse(404);
});

test('before({ analyticsScript }) serves an empty script, and does not log it', async () => {
  const logger = getLogger('http');
  const info = vi.spyOn(logger, 'info');

  const app = createExpressServer(createRouter());
  app.use(before({ analyticsScript: '/analytics.js' }));
  app.use(after());

  const client = await createTestClient(app);
  let response = await client.get('/analytics.js?v=1');

  expect(response.headers.get('content-type')).toEqual('text/javascript');
  await expect(response).toMatchResponse(200, '// no-op analytics proxy');
  expect(info).not.toHaveBeenCalled();

  // Only that path
  response = await client.get('/analytics.js/x');

  await expect(response).toMatchResponse(404);
  expect(info).toHaveBeenCalledWith(
    'http response',
    expect.objectContaining({ path: '/analytics.js/x' }),
  );
});

test('before() serves the ANALYTICS_SCRIPT path, read for each request', async () => {
  const logger = getLogger('http');
  const info = vi.spyOn(logger, 'info');

  // Made before the config is loaded, like at import in an app
  resetConfig();
  let off, fromConfig;
  try {
    off = before({ analyticsScript: false });
    fromConfig = before();
  } finally {
    loadConfig(config);
  }
  const app = createExpressServer(createRouter());
  app.use(fromConfig);
  app.use(after());
  const offApp = createExpressServer(createRouter());
  offApp.use(off);
  offApp.use(after());

  const client = await createTestClient(app);
  const offClient = await createTestClient(offApp);

  await expect(client.get('/analytics.js')).resolves.toMatchResponse(404);

  const reset = overrideConfig({ ANALYTICS_SCRIPT: '/analytics.js' });
  try {
    info.mockClear();
    const response = await client.get('/analytics.js');

    await expect(response).toMatchResponse(200, '// no-op analytics proxy');
    expect(info).not.toHaveBeenCalled();

    // `false` turns it off, also with ANALYTICS_SCRIPT set
    await expect(offClient.get('/analytics.js')).resolves.toMatchResponse(404);
  } finally {
    reset();
  }
});

test.each<BeforeMiddlewareOptions['csrf']>([true, false, {}])(
  'before() csrf(%s)',
  async (csrf) => {
    const app = createExpressServer(createRouter());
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
      await expect(response).toMatchResponse(
        403,
        expect.objectContaining({
          detail: 'Missing CSRF cookie',
        }),
      );
    } else if (csrf === false) {
      await expect(response).toMatchResponse(201);
    }
  },
);

test('before() useCspNonce', async () => {
  const app = createExpressServer(createRouter());
  app.use(before());
  app.post(
    '/',
    route(() => {
      return [201, { nonce: useCspNonce() }];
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

  await expect(response).toMatchResponse(201, {
    nonce: expect.any(String),
  });

  expect(response.headers.get('content-security-policy')).toContain(
    `nonce-${response.jsonData?.nonce}`,
  );
});

test.each([true, false])('before(urlencoded=%s)', async (urlencoded) => {
  const onBody = vi.fn();

  const app = createExpressServer(createRouter());
  app.use(before({ urlencoded }));
  app.post(
    '/',
    route((req) => {
      const body = req.body;
      onBody(body);
      return [201, body];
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
    await expect(response).toMatchResponse(201, payload);
  } else {
    expect(onBody).toHaveBeenCalledWith({});
    await expect(response).toMatchResponse(201, {});
  }
});

test('before() without body parsers leaves req.body alone', async () => {
  const onBody = vi.fn();

  const app = createRouter();
  app.use(before({ json: false }));
  app.post(
    '/',
    route((req) => {
      onBody(req.body);
      return 204;
    }),
  );

  const client = await createTestClient(app);

  await expect(
    client.post('/', { body: JSON.stringify({ foo: 'bar' }) }),
  ).resolves.toMatchResponse(204);
  expect(onBody).toHaveBeenCalledWith(undefined);
});

function createTransactionApp({
  transaction,
  handler = route(() => [201, { id: '1' }]),
  onError,
}: {
  transaction: (fn: () => Promise<void>) => Promise<void>;
  handler?: RequestHandler;
  onError?: (error: Error) => void;
}) {
  const app = createRouter();
  app.use(before());
  app.post('/', withTransaction({ transaction }), handler);
  app.use(after());
  app.use(errorHandler({ onError }));
  return app;
}

function recordTransaction(events: string[]) {
  return async (fn: () => Promise<void>) => {
    events.push('begin');
    try {
      await fn();
      events.push('commit');
    } catch (error) {
      events.push('rollback');
      throw error;
    }
  };
}

test('middleware withTransaction commits successful requests and rolls back failed ones', async () => {
  const events: string[] = [];
  const app = createTransactionApp({
    transaction: recordTransaction(events),
    handler: route((req) => {
      if (req.body.error) {
        throw new Error('test');
      }
      return [201, { id: '1' }];
    }),
  });

  const client = await createTestClient(app);

  let response = await client.post('/');

  await expect(response).toMatchResponse(201, { id: '1' });
  expect(events).toEqual(['begin', 'commit']);

  response = await client.post('/', {
    body: JSON.stringify({ error: true }),
  });

  await expect(response).toMatchResponse(500, expect.any(Object));
  expect(events).toEqual(['begin', 'commit', 'begin', 'rollback']);
});

test('middleware withTransaction sends the response after the commit', async () => {
  const events: string[] = [];
  const app = createTransactionApp({
    transaction: async (fn) => {
      await fn();
      await new Promise((resolve) => setTimeout(resolve, 20));
      events.push('commit');
    },
  });

  const client = await createTestClient(app);
  const response = await client.post('/');

  await expect(response).toMatchResponse(201, { id: '1' });
  expect(events).toEqual(['commit']);
});

test('middleware withTransaction keeps the first response when the response is ended twice', async () => {
  const events: string[] = [];
  const app = createTransactionApp({
    transaction: recordTransaction(events),
    handler: (req, res, next) => {
      res.status(201).json({ id: '1' });
      next(new Error('after response'));
    },
  });

  const client = await createTestClient(app);
  const response = await client.post('/');

  await expect(response).toMatchResponse(201, { id: '1' });
  expect(response.headers.get('content-length')).toEqual('10');
  expect(events).toEqual(['begin', 'commit']);
});

test('middleware withTransaction responds with an error when the commit fails', async () => {
  const app = createTransactionApp({
    transaction: async (fn) => {
      await fn();
      throw new Error('commit failed');
    },
    handler: (req, res) => {
      res.cookie('session', 'abc');
      res.status(201).send('<p>created</p>');
    },
  });

  const client = await createTestClient(app);
  const response = await client.post('/');

  await expect(response).toMatchResponse(500, expect.any(Object));
  expect(response.headers.get('content-type')).toContain('application/json');
  expect(response.headers.getSetCookie()).not.toContainEqual(
    expect.stringContaining('session=abc'),
  );
});

test('middleware withTransaction sends the response when only onCommit() hooks fail', async () => {
  const error = vi
    .spyOn(getLogger('http'), 'error')
    .mockImplementation(() => {});
  const hookError = new CommitHookError([new Error('No email')]);
  const app = createTransactionApp({
    transaction: async (fn) => {
      await fn();
      throw hookError;
    },
  });

  const client = await createTestClient(app);
  const response = await client.post('/');

  // The data is saved, so the client must not retry.
  await expect(response).toMatchResponse(201, { id: '1' });
  expect(error).toHaveBeenCalledTimes(1);
  expect(error).toHaveBeenCalledWith(hookError);

  error.mockRestore();
});

test('middleware withTransaction sends a streamed response after the commit', async () => {
  const app = createTransactionApp({
    transaction: async (fn) => {
      await fn();
    },
    handler: (req, res) => {
      res.write('partial ');
      res.end('rest');
    },
  });

  const client = await createTestClient(app);
  const response = await client.post('/');

  await expect(response.text()).resolves.toEqual('partial rest');
});

test('middleware withTransaction cuts off a streamed response when the commit fails', async () => {
  const app = createTransactionApp({
    transaction: async (fn) => {
      await fn();
      throw new Error('commit failed');
    },
    handler: (req, res) => {
      res.write('partial');
      res.end('rest');
    },
  });

  const client = await createTestClient(app);
  const response = await client.post('/', { json: false });

  await expect(response.text()).rejects.toThrow();
});

test('middleware withTransaction cuts off the response when ending it fails', async () => {
  const app = createTransactionApp({
    transaction: async (fn) => {
      await fn();
    },
    handler: (req, res) => {
      res.end(123 as unknown as string);
    },
  });

  const client = await createTestClient(app);

  await expect(client.post('/')).rejects.toThrow();
});

test('middleware withTransaction passes on errors from starting the transaction', async () => {
  const handler = vi.fn();
  const app = createTransactionApp({
    transaction: async () => {
      throw new Error('begin failed');
    },
    handler,
  });

  const client = await createTestClient(app);
  const response = await client.post('/');

  await expect(response).toMatchResponse(500, expect.any(Object));
  expect(handler).not.toHaveBeenCalled();
});

test('middleware withTransaction sends the error response when the rollback fails', async () => {
  const app = createTransactionApp({
    transaction: async (fn) => {
      try {
        await fn();
      } catch (error) {
        throw new Error('rollback failed', { cause: error });
      }
    },
    handler: route(() => [400, { error: 'bad' }]),
  });

  const client = await createTestClient(app);
  const response = await client.post('/');

  await expect(response).toMatchResponse(400, { error: 'bad' });
});

test('middleware withTransaction rolls back when the handler is done after the client went away', async () => {
  const events: string[] = [];
  const rolledBack = Promise.withResolvers<void>();
  const handlerStarted = Promise.withResolvers<void>();
  const onError = vi.fn();

  const app = createTransactionApp({
    transaction: async (fn) => {
      try {
        await fn();
      } finally {
        events.push('transaction done');
        rolledBack.resolve();
      }
    },
    handler: (req, res) => {
      handlerStarted.resolve();
      res.once('close', () => {
        events.push('handler done');
        res.json({ id: '1' });
      });
    },
    onError,
  });

  const controller = new AbortController();
  const client = await createTestClient(app);
  const request = client.post('/', { signal: controller.signal });
  await handlerStarted.promise;
  controller.abort();

  await expect(request).rejects.toThrow();

  await rolledBack.promise;

  expect(events).toEqual(['handler done', 'transaction done']);
  expect(onError).not.toHaveBeenCalled();
});

test('composeMiddleware flattens deeply nested middleware arrays', async () => {
  const { composeMiddleware } = await import('../middleware.js');
  const order: number[] = [];
  const mw =
    (n: number): RequestHandler =>
    (_req, _res, next) => {
      order.push(n);
      next();
    };

  const app = createRouter();
  app.get(
    '/',
    composeMiddleware([[mw(1), [mw(2), [mw(3)]]], mw(4)]),
    (_req, res) => void res.json({ order }),
  );

  const client = await createTestClient(app);

  await expect(client.get('/')).resolves.toMatchResponse(200, {
    order: [1, 2, 3, 4],
  });
});

test('route() sends plain numeric arrays instead of treating them as status tuples', async () => {
  const app = createRouter();
  app.use(before());
  app.get(
    '/ids',
    route(() => [1, 2] as any),
  );
  app.get(
    '/codes',
    route(() => [200, 201, 202] as any),
  );
  app.use(errorHandler());

  const client = await createTestClient(app);

  await expect(client.get('/ids')).resolves.toMatchResponse(200, [1, 2]);
  await expect(client.get('/codes')).resolves.toMatchResponse(
    200,
    [200, 201, 202],
  );
});

test('withTransaction handles a synchronous error before any response is held', async () => {
  const syncError = new Error('sync next failure');
  const middleware = withTransaction({
    transaction: async (fn) => {
      await fn();
    },
  });

  const headers = new Map<string, string | string[]>([
    ['set-cookie', ['aid=1']],
  ]);
  const res = Object.assign(new (await import('node:events')).EventEmitter(), {
    headersSent: false,
    statusCode: 200,
    end: vi.fn(),
    getHeaders: () => Object.fromEntries(headers),
    getHeaderNames: () => [...headers.keys()],
    removeHeader: (name: string) => headers.delete(name),
    setHeader: (name: string, value: string | string[]) =>
      headers.set(name, value),
  });
  const next = vi
    .fn()
    .mockImplementationOnce(() => {
      throw syncError;
    })
    .mockImplementationOnce(() => {});

  await middleware({} as any, res as any, next);

  expect(next).toHaveBeenCalledTimes(2);
  expect(next).toHaveBeenLastCalledWith(syncError);
  expect(res.listenerCount('close')).toBe(0);
});

test('withTransaction destroys a streamed response if the transaction fails before res.end', async () => {
  const streamed = Promise.withResolvers<void>();
  const app = createTransactionApp({
    transaction: async (fn) => {
      void fn();
      await streamed.promise;
      throw new Error('transaction aborted mid-stream');
    },
    handler: (_req, res) => {
      res.write('partial');
      streamed.resolve();
    },
  });

  const client = await createTestClient(app);
  const response = await client.post('/', { json: false });

  await expect(response.text()).rejects.toThrow();
});

test.each([
  [{}, true],
  [{ anonymousCookie: false }, false],
  [{ cookies: false }, false],
  [{ cookies: false, anonymousCookie: true }, true],
] satisfies [BeforeMiddlewareOptions, boolean][])(
  'before(%o) sets the aid cookie: %s',
  async (options, setsCookie) => {
    const app = createRouter();
    app.use(before(options));
    app.get(
      '/',
      route(() => ({ aid: useAnonymousSession() ?? null })),
    );

    const client = await createTestClient(app);
    const response = await client.get('/');
    const body = await response.clone().json();

    expect(response.headers.get('set-cookie') ?? '').toMatch(
      setsCookie ? /^aid=/ : /^$/,
    );
    expect(body.aid).toEqual(setsCookie ? expect.any(String) : null);

    await client.close();
  },
);

test.each([
  [{}, 'info'],
  [{ logRequestStart: true }, 'info'],
  [{ logRequestStart: false }, 'debug'],
] satisfies [BeforeMiddlewareOptions, 'info' | 'debug'][])(
  'before(%o) logs the http request line at %s level',
  async (options, level) => {
    const logger = getLogger('http');
    const info = vi.spyOn(logger, 'info');
    const debug = vi.spyOn(logger, 'debug');

    const app = createRouter();
    app.use(before(options));
    app.get(
      '/',
      route(() => 204),
    );

    const client = await createTestClient(app);

    await expect(client.get('/')).resolves.toMatchResponse(204);

    await client.close();

    const requestLines = (spy: typeof info) =>
      spy.mock.calls.filter(([message]) => message === 'http request');

    expect(requestLines(level === 'info' ? info : debug)).toHaveLength(1);
    expect(requestLines(level === 'info' ? debug : info)).toHaveLength(0);
    expect(
      info.mock.calls.filter(([message]) => message === 'http response'),
    ).toEqual([
      [
        'http response',
        expect.objectContaining({ method: 'GET', path: '/', status: 204 }),
      ],
    ]);

    info.mockRestore();
    debug.mockRestore();
  },
);

test('before() skips redaction for disabled lines and keeps the metric', async () => {
  const app = createRouter();
  app.use(before({ logRequestStart: false }));
  app.get('/cb', () => 204);
  await using client = await createTestClient(app);
  const distribution = vi.spyOn(metrics, 'distribution');
  const write = vi.fn(() => true);
  const decode = vi.mocked(querystring.unescape);

  for (const level of ['warn', 'info', 'debug']) {
    const factory = createLoggerFactory({
      level,
      outputs: [{ write, captureError() {} }],
    });
    decode.mockClear();
    await factory.run(() => client.get('/cb?%63ode=secret'));

    // At info only the response needs the URL. At warn neither line does.
    if (level !== 'debug') {
      expect(decode).toHaveBeenCalledTimes(level === 'warn' ? 0 : 1);
    }
  }

  const response = expect.objectContaining({
    message: 'http response',
    url: '/cb?%63ode=[redacted]',
  });

  expect(write.mock.calls).toEqual([
    [response],
    [
      expect.objectContaining({
        message: 'http request',
        query: { code: '[redacted]' },
      }),
    ],
    [response],
  ]);
  expect(distribution).toHaveBeenCalledTimes(3);
});

test('before() skips decoding plain query names in the logs', async () => {
  vi.mocked(querystring.unescape).mockClear();
  const app = createRouter();
  app.use(before());
  app.get('/cb', () => 204);
  const client = await createTestClient(app);

  await client.get('/cb?page=2&%63ode=a');
  await client.close();

  expect(querystring.unescape).toHaveBeenCalledWith('%63ode');
  expect(querystring.unescape).not.toHaveBeenCalledWith('page');
});

test.each([
  [
    'the default params',
    {},
    '/cb?code=abc&state=xyz&page=2',
    '/cb?code=[redacted]&state=[redacted]&page=2',
    { code: '[redacted]', state: '[redacted]', page: '2' },
  ],
  [
    'encoded, repeated and other case names',
    {},
    '/cb?%63ode=a&Token=b&token=c&token=d&access+token=e&q=a%20b',
    '/cb?%63ode=[redacted]&Token=[redacted]&token=[redacted]&token=[redacted]&access+token=e&q=a%20b',
    {
      code: '[redacted]',
      Token: '[redacted]',
      token: '[redacted]',
      'access token': 'e',
      q: 'a b',
    },
  ],
  [
    'values for a name with a space but not a literal plus',
    { redactQuery: ['access key'] },
    '/cb?access+key=a&access%20key=b&access%2Bkey=c',
    '/cb?access+key=[redacted]&access%20key=[redacted]&access%2Bkey=c',
    { 'access key': '[redacted]', 'access+key': 'c' },
  ],
  [
    'a param with no value',
    {},
    '/cb?code&state=',
    '/cb?code=[redacted]&state=[redacted]',
    { code: '[redacted]', state: '[redacted]' },
  ],
  [
    'its own list, in place of the defaults',
    { redactQuery: ['Secret'] },
    '/cb?secret=s&code=c',
    '/cb?secret=[redacted]&code=c',
    { secret: '[redacted]', code: 'c' },
  ],
  [
    'nothing when the list is empty',
    { redactQuery: [] },
    '/cb?code=c',
    '/cb?code=c',
    { code: 'c' },
  ],
  [
    'the params of the page in `next`',
    {},
    '/cb?next=%2Fa%3Ftoken%3Db%26c%3Dd&other=%2Fa%3Ftoken%3Db',
    '/cb?next=%2Fa%3Ftoken%3D%5Bredacted%5D%26c%3Dd&other=%2Fa%3Ftoken%3Db',
    { next: '/a?token=[redacted]&c=d', other: '/a?token=b' },
  ],
  [
    'only the first page when `next` has a `next`',
    {},
    '/cb?next=%2Fa%3Fnext%3D%2Fb%3Ftoken%3Dc',
    '/cb?next=%2Fa%3Fnext%3D%2Fb%3Ftoken%3Dc',
    { next: '/a?next=/b?token=c' },
  ],
  [
    'the params of each page when `next` is repeated',
    {},
    '/cb?next=/a?token=b&next=/c?code=d',
    '/cb?next=%2Fa%3Ftoken%3D%5Bredacted%5D&next=%2Fc%3Fcode%3D%5Bredacted%5D',
    { next: ['/a?token=[redacted]', '/c?code=[redacted]'] },
  ],
  [
    'nothing in a `next` without secrets',
    {},
    '/cb?next=/a?b=c&next',
    '/cb?next=/a?b=c&next',
    { next: ['/a?b=c', ''] },
  ],
  ['nothing when there is no query', {}, '/cb', '/cb', {}],
] satisfies [
  string,
  BeforeMiddlewareOptions,
  string,
  string,
  Record<string, unknown>,
][])(
  'before() hides %s in the request log',
  async (_, options, url, loggedUrl, loggedQuery) => {
    const info = vi.spyOn(getLogger('http'), 'info');
    let query: Record<string, unknown> = {};

    const app = createRouter();
    app.use(before(options));
    app.get('/cb', (req, res) => {
      query = { ...req.query };
      res.status(204).end();
    });

    const client = await createTestClient(app);

    await expect(client.get(url)).resolves.toMatchResponse(204);

    await client.close();

    const line = (message: string) =>
      info.mock.calls.find(([m]) => m === message)?.[1];

    expect(line('http request')).toMatchObject({
      url: loggedUrl,
      path: '/cb',
      query: loggedQuery,
    });
    expect(line('http request')?.query).toEqual(loggedQuery);
    expect(line('http response')).toMatchObject({ url: loggedUrl });
    // The app still gets the values
    expect(Object.values(query)).not.toContain('[redacted]');

    info.mockRestore();
  },
);

describe('temporary tokens in the request log', () => {
  const auth = createAuth({
    tokenStorage: new MemoryTokenStorage(),
    getUserById: async (id) => ({ id }),
    filterUser: (user) => user,
    providers: [],
  });

  async function getLoggedLines(
    getUrl: (token: string) => string,
    {
      options,
      getReferer,
    }: {
      options?: BeforeMiddlewareOptions;
      getReferer?: (token: string) => string;
    } = {},
  ) {
    const info = vi.spyOn(getLogger('http'), 'info');
    const warn = vi.spyOn(getLogger(), 'warn');
    const token = await auth.createTemporaryToken(
      { id: '1' },
      { purpose: 'passwordless-login' },
    );
    let params: Record<string, unknown> = {};

    const app = createRouter();
    app.use(before(options));
    app.get('/login/:token', (req, res) => {
      params = req.params;
      res.status(204).end();
    });
    app.use(notFound());
    app.use(errorHandler());

    const client = await createTestClient(app);
    const response = await client.get(getUrl(token), {
      headers: getReferer ? { Referer: getReferer(token) } : {},
    });
    await client.close();

    const line = (message: string) =>
      info.mock.calls.find(([m]) => m === message)?.[1];
    const lines = {
      request: line('http request'),
      response: line('http response'),
      warnings: warn.mock.calls.map(([message]) => message),
    };

    info.mockRestore();
    warn.mockRestore();

    // Not a part of it either
    expect(JSON.stringify(lines)).not.toContain(token.slice(-40));

    return { ...lines, token, params, status: response.status };
  }

  test('are hidden in the path, and the route still gets them', async () => {
    const { request, response, params, token } = await getLoggedLines(
      (x) => `/login/${x}?page=2`,
    );

    expect(request).toMatchObject({
      url: '/login/[redacted]?page=2',
      path: '/login/[redacted]',
      query: { page: '2' },
    });
    expect(response).toMatchObject({
      url: '/login/[redacted]?page=2',
      path: '/login/[redacted]',
      route: '/login/:token',
      status: 204,
    });
    expect(params).toEqual({ token });
  });

  test('are hidden in query params, also with no redacted params', async () => {
    const { request } = await getLoggedLines(
      (x) =>
        `/login/a?next=${encodeURIComponent(`/login/${x}?a=b`)}&t=${x}&t=c`,
      { options: { redactQuery: [] } },
    );

    expect(request).toMatchObject({
      url: '/login/a?next=%2Flogin%2F[redacted]%3Fa%3Db&t=[redacted]&t=c',
      query: { next: '/login/[redacted]?a=b', t: ['[redacted]', 'c'] },
    });
  });

  test('are hidden in the referer, with the redacted params', async () => {
    const { request } = await getLoggedLines(() => '/login/a', {
      getReferer: (x) => `https://example.com/login/${x}?code=abc`,
    });

    expect(request).toMatchObject({
      referer: 'https://example.com/login/[redacted]?code=[redacted]',
    });
  });

  test('are hidden in the message of a 404', async () => {
    const { status, warnings } = await getLoggedLines((x) => `/old/${x}`);

    expect(status).toBe(404);
    expect(warnings).toEqual(['404: Could not GET /old/[redacted]']);
  });

  test('are hidden when they are the name of a query param', async () => {
    const { request } = await getLoggedLines((x) => `/login/a?${x}`);

    expect(request).toMatchObject({
      url: '/login/a?[redacted]',
      query: { '[redacted]': '' },
    });
  });

  test('are hidden in the message of a 400 for a broken path', async () => {
    const { status, warnings } = await getLoggedLines((x) => `/login/${x}%`);

    expect(status).toBe(400);
    expect(warnings).toEqual(["400: Failed to decode param '[redacted]%'"]);
  });
});

test('before() keeps __proto__ as a query field and copies repeated values', async () => {
  const info = vi.spyOn(getLogger('http'), 'info');
  const app = createRouter();
  app.use(before());
  app.get('/cb', (req) => {
    const values = req.query['__proto__'];
    if (Array.isArray(values)) {
      values.push('later');
    }
    return 204;
  });
  await using client = await createTestClient(app);

  await client.get('/cb?__proto__=a&__proto__=b&code=secret');

  const query = info.mock.calls.find(([m]) => m === 'http request')?.[1]?.query;

  expect(Object.getPrototypeOf(query)).toBe(Object.prototype);
  expect(query).toEqual({ ['__proto__']: ['a', 'b'], code: '[redacted]' });
});

test('before() reads only the enumerable query fields in order', async () => {
  const info = vi.spyOn(getLogger('http'), 'info');
  const app = createRouter();
  app.use((req, _res, next) => {
    const tags = ['ski'];
    req.query = {
      tags,
      get page() {
        tags.push('hike');
        Object.defineProperty(this, 'private', { enumerable: false });
        return '2';
      },
      private: 'hidden',
      [Symbol('extra')]: 'hidden',
    };
    next();
  });
  app.use(before());
  app.get('/cb', () => 204);
  await using client = await createTestClient(app);

  await client.get('/cb');

  const query = info.mock.calls.find(([m]) => m === 'http request')?.[1]?.query;

  expect(query).toEqual({ tags: ['ski', 'hike'], page: '2' });
});

test('before() logs query values that are not text as they are', async () => {
  const info = vi.spyOn(getLogger('http'), 'info');

  const app = createRouter();
  app.use((req, _res, next) => {
    req.query = { page: 2 } as unknown as typeof req.query;
    next();
  });
  app.use(before());
  app.get(
    '/',
    route(() => 204),
  );

  const client = await createTestClient(app);

  await expect(client.get('/')).resolves.toMatchResponse(204);

  await client.close();

  expect(info).toHaveBeenCalledWith(
    'http request',
    expect.objectContaining({ query: { page: 2 } }),
  );

  info.mockRestore();
});

test('before() logs the http response when a middleware in before() fails', async () => {
  const info = vi.spyOn(getLogger('http'), 'info');
  const auth = {
    middleware: () => (req: any, res: any, next: any) =>
      next(new Error('auth is down')),
  } as unknown as BeforeMiddlewareOptions['auth'];

  const app = createRouter();
  app.use(before({ auth }));
  app.get(
    '/',
    route(() => 204),
  );
  app.use(errorHandler());

  const client = await createTestClient(app);

  await expect(client.get('/')).resolves.toMatchResponse(500);

  await client.close();

  const messages = info.mock.calls.map(([message]) => message);

  expect(messages).not.toContain('http request');
  expect(info).toHaveBeenCalledWith(
    'http response',
    expect.objectContaining({ status: 500 }),
  );
  expect(info.mock.calls.at(-1)?.[1]).not.toHaveProperty('aborted');

  info.mockRestore();
});

test('before() logs the http response when the client goes away first', async () => {
  const logger = getLogger('http');
  const responseLogged = Promise.withResolvers<{
    context: Record<string, unknown>;
    requestId: string | undefined;
  }>();
  const info = vi
    .spyOn(logger, 'info')
    .mockImplementation((message, context = {}) => {
      if (message === 'http response') {
        responseLogged.resolve({ context, requestId: useRequestId() });
      }
    });
  const distribution = vi.spyOn(metrics, 'distribution');

  const handlerStarted = Promise.withResolvers<void>();
  const app = createRouter();
  app.use(before());
  app.get('/hang', () => {
    handlerStarted.resolve();
  });

  const server = http.createServer(app).listen(0);
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const controller = new AbortController();
  const request = fetch(`http://localhost:${port}/hang`, {
    headers: { 'X-Request-ID': 'request-1' },
    signal: controller.signal,
  });
  await handlerStarted.promise;
  controller.abort();

  await expect(request).rejects.toThrow();

  const { context, requestId } = await responseLogged.promise;

  expect(context).toEqual(
    expect.objectContaining({ path: '/hang', aborted: true }),
  );
  expect(context.status).toBeUndefined();
  expect(requestId).toEqual('request-1');
  expect(distribution).not.toHaveBeenCalledWith(
    'http_request_duration_seconds',
    expect.anything(),
    expect.anything(),
  );

  server.close();
  info.mockRestore();
  distribution.mockRestore();
});

test('before() logs the full path when a mounted router ends the response', async () => {
  const info = vi.spyOn(getLogger('http'), 'info');

  const router = createRouter();
  router.get('/me', (req, res) => {
    res.status(204).end();
  });
  router.get('/login', (req, res) => {
    res.redirect('/');
  });
  const app = createRouter();
  app.use(before());
  app.use('/api/auth', router);

  const client = await createTestClient(app);

  await expect(client.get('/api/auth/me?x=1')).resolves.toMatchResponse(204);
  await expect(client.get('/api/auth/login')).resolves.toMatchResponse(302);

  await client.close();

  expect(
    info.mock.calls.filter(([message]) => message === 'http response'),
  ).toEqual([
    [
      'http response',
      expect.objectContaining({
        url: '/api/auth/me?x=1',
        path: '/api/auth/me',
        route: '/api/auth/me',
        status: 204,
      }),
    ],
    [
      'http response',
      expect.objectContaining({
        url: '/api/auth/login',
        path: '/api/auth/login',
        route: '/api/auth/login',
        status: 302,
      }),
    ],
  ]);

  info.mockRestore();
});

test('before() logs the full path in both lines when it is mounted', async () => {
  const info = vi.spyOn(getLogger('http'), 'info');

  const router = createRouter();
  router.post('/', (req, res) => {
    res.status(204).end();
  });
  const app = createRouter();
  app.use('/webhooks/stripe', before({ json: false }), router);

  const client = await createTestClient(app);

  await expect(client.post('/webhooks/stripe?id=1')).resolves.toMatchResponse(
    204,
  );

  await client.close();

  expect(
    info.mock.calls
      .filter(([message]) => message.startsWith('http '))
      .map(([message, context]) => [message, context?.path]),
  ).toEqual([
    ['http request', '/webhooks/stripe'],
    ['http response', '/webhooks/stripe'],
  ]);

  info.mockRestore();
});

import { CommitHookError } from '@devmoods/postgres';
import { type } from 'arktype';
import { Hono } from 'hono';

import { createAppFetch } from '../appFetch.js';
import { useRequestId } from '../context.js';
import { BadRequest } from '../errors.js';
import {
  before,
  createRouter,
  errorHandler,
  fromHttpHandler,
  generateCsrfToken,
  impress,
  notFound,
  rateLimit,
  readBody,
  toHttpRequest,
  toHttpResponse,
  toResponse,
  withTransaction,
} from '../hono/index.js';
import { compileTrust } from '../hono/request.js';
import { type HttpHandler } from '../http.js';
import { useCspNonce } from '../middleware.js';
import { createRedis } from '../redis.js';
import { parseRoutes } from '../routes.js';
import { createTestClient } from '../vitest/index.js';

const json = (body: unknown, headers: Record<string, string> = {}) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
});

/** Calls the app like the server does, with a socket and `c.env`. */
const fetchApp = (app: ReturnType<typeof impress>) =>
  createAppFetch(app.listener);

describe('compileTrust', () => {
  test('like Express', () => {
    expect(compileTrust(true)('1.2.3.4', 5)).toBe(true);
    expect(compileTrust(false)('127.0.0.1', 0)).toBe(false);
    expect(compileTrust(1)('1.2.3.4', 0)).toBe(true);
    expect(compileTrust(1)('1.2.3.4', 1)).toBe(false);
    expect(compileTrust('loopback, 10.0.0.0/8')('10.1.2.3', 0)).toBe(true);
    expect(compileTrust('loopback')('8.8.8.8', 0)).toBe(false);
  });
});

describe('toHttpRequest', () => {
  const app = () => {
    const created = impress();
    created.get('/req', (c) => {
      const { method, path, ip, host, protocol, cookies, headers } =
        toHttpRequest(c);
      return c.json({
        method,
        path,
        ip: ip ?? null,
        host: host ?? null,
        protocol,
        cookies,
        accept: headers.accept ?? null,
        get: toHttpRequest(c).get('x-test') ?? null,
        accepts: toHttpRequest(c).accepts(['html', 'json']),
        image: toHttpRequest(c).accepts(['image/png']),
        xml: toHttpRequest(c).accepts(['xml']),
      });
    });
    return created;
  };

  test('under Node, it follows trust proxy', async () => {
    const response = await fetchApp(app())('http://example.com/req', {
      headers: {
        cookie: 'a=1',
        'x-test': 'yes',
        accept: 'application/json, application/xml;q=0.5',
        'x-forwarded-for': '8.8.8.8',
        'x-forwarded-proto': 'https, http',
        'x-forwarded-host': 'public.example.com',
      },
    });
    expect(await response.json()).toEqual({
      method: 'GET',
      path: '/req',
      ip: '8.8.8.8',
      host: 'public.example.com',
      protocol: 'https',
      cookies: { a: '1' },
      accept: 'application/json, application/xml;q=0.5',
      get: 'yes',
      accepts: 'json',
      image: false,
      xml: 'xml',
    });
  });

  test('a proxy that is not trusted is not followed', async () => {
    const response = await fetchApp(impressWithTrust(false))(
      'https://example.com/req',
      {
        headers: {
          accept: 'text/html',
          'x-forwarded-for': '8.8.8.8',
          'x-forwarded-proto': 'http',
          'x-forwarded-host': 'public.example.com',
        },
      },
    );
    expect(await response.json()).toMatchObject({
      ip: '127.0.0.1',
      host: 'example.com',
      protocol: 'https',
      accepts: 'html',
    });
  });

  test('*/* takes the first type, like Express', async () => {
    const response = await fetchApp(app())('http://example.com/req', {
      headers: { accept: 'text/plain, */*' },
    });
    expect(await response.json()).toMatchObject({
      accepts: 'html',
      image: 'image/png',
    });
  });

  test('with no Accept, nothing is accepted', async () => {
    const response = await app().request('/req');
    expect(await response.json()).toMatchObject({ accepts: false });
  });

  test('without Node there is no IP address', async () => {
    const response = await app().request('http://example.com/req', {
      headers: { 'x-test': 'yes' },
    });
    expect(await response.json()).toMatchObject({
      ip: null,
      host: null,
      protocol: 'http',
      get: 'yes',
      accept: null,
    });
  });

  function impressWithTrust(trustProxy: boolean) {
    const trusting = impress({ trustProxy });
    trusting.get('/req', (c) => {
      const { ip, host, protocol } = toHttpRequest(c);
      return c.json({
        ip,
        host,
        protocol,
        accepts: toHttpRequest(c).accepts(['html', 'json']),
      });
    });
    return trusting;
  }
});

test('toHttpResponse sets cookies like Express', async () => {
  const app = new Hono();
  app.get('/', (c) => {
    const res = toHttpResponse(c);
    res.cookie('a', '1', { maxAge: 60_000, sameSite: 'lax', path: '/a' });
    res.cookie('b', '2', { sameSite: true });
    res.cookie('c', '3');
    res.setHeader('X-Test', 'yes');
    res.redirect('/elsewhere');
    return c.redirect(res.redirectTo!);
  });
  const response = await app.request('/');
  expect(response.status).toBe(302);
  expect(response.headers.get('location')).toBe('/elsewhere');
  expect(response.headers.get('x-test')).toBe('yes');
  expect(response.headers.getSetCookie()).toEqual([
    'a=1; Max-Age=60; Path=/a; SameSite=Lax',
    'b=2; Path=/; SameSite=Strict',
    'c=3; Path=/',
  ]);
});

describe('readBody', () => {
  const app = new Hono();
  app.all('/', async (c) => c.json({ body: await readBody(c) }));
  app.onError(errorHandler({ onError: () => {} }));

  test.each([
    ['GET', undefined, undefined, {}],
    ['POST', 'application/json', '', {}],
    ['POST', 'application/json', '{"a":1}', { a: 1 }],
    [
      'POST',
      'application/x-www-form-urlencoded',
      'a=1&a=2&b=3',
      { a: ['1', '2'], b: '3' },
    ],
    ['POST', 'text/plain', 'hello', {}],
    ['POST', undefined, 'hello', {}],
  ])('%s %s %s', async (method, contentType, body, expected) => {
    const response = await app.request('/', {
      method,
      headers: contentType ? { 'content-type': contentType } : {},
      body,
    });
    expect(await response.json()).toEqual({ body: expected });
  });

  test('a form with a file', async () => {
    const form = new FormData();
    form.set('name', 'Kari');
    const response = await app.request('/', { method: 'POST', body: form });
    expect(await response.json()).toEqual({ body: { name: 'Kari' } });
  });

  test('bad JSON is a 400', async () => {
    const response = await app.request('/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{',
    });
    expect(response.status).toBe(400);
  });
});

describe('fromHttpHandler', () => {
  const run = async (handler: HttpHandler) => {
    const app = new Hono();
    app.use(fromHttpHandler(handler));
    app.get('/', (c) => c.text('after'));
    app.onError(errorHandler({ onError: () => {} }));
    const response = await app.request('/');
    return [response.status, await response.text()];
  };

  test('next() goes on', async () => {
    expect(await run((req, res, next) => next())).toEqual([200, 'after']);
  });

  test('next(error) is an error', async () => {
    const [status] = await run((req, res, next) => next(BadRequest('no')));
    expect(status).toBe(400);
  });

  test('a redirect ends the request', async () => {
    const [status] = await run((req, res) => {
      res.redirect('/login');
    });
    expect(status).toBe(302);
  });

  test('an async redirect ends the request', async () => {
    const [status] = await run(async (req, res) => {
      await Promise.resolve();
      res.redirect('/login');
    });
    expect(status).toBe(302);
  });

  test('a throw is an error', async () => {
    const [status] = await run(async () => {
      throw BadRequest('no');
    });
    expect(status).toBe(400);
  });
});

describe('toResponse', () => {
  const respond = async (result: unknown, successStatus?: number) => {
    const app = new Hono();
    app.get('/', (c) => toResponse(c, result, successStatus));
    const response = await app.request('/');
    return {
      status: response.status,
      type: response.headers.get('content-type'),
      extra: response.headers.get('x-extra'),
      body: await response.text(),
    };
  };

  test.each([
    [new Response('raw', { status: 203 }), undefined, 203, 'raw'],
    [undefined, undefined, 204, ''],
    [undefined, 202, 202, ''],
    [201, undefined, 201, ''],
    [[201, { a: 1 }], undefined, 201, '{"a":1}'],
    [[200, 'text', { 'X-Extra': 'yes' }], undefined, 200, 'text'],
    [[204, { a: 1 }], undefined, 204, ''],
    [[200, null], undefined, 200, ''],
    [
      [200, { a: 1 }, 'not headers'],
      undefined,
      200,
      '[200,{"a":1},"not headers"]',
    ],
    [[1.5, 'x'], undefined, 200, '[1.5,"x"]'],
    [{ a: 1 }, 201, 201, '{"a":1}'],
    ['hello', undefined, 200, 'hello'],
  ])(
    '%j (success %s) is %s %s',
    async (result, successStatus, status, body) => {
      const response = await respond(result, successStatus);
      expect(response).toMatchObject({ status, body });
    },
  );

  test('a string is HTML, unless it says otherwise', async () => {
    expect(await respond('<p>')).toMatchObject({
      type: 'text/html; charset=utf-8',
    });
    expect(
      await respond([200, 'a: 1', { 'content-type': 'text/yaml' }]),
    ).toMatchObject({ type: 'text/yaml' });
    expect(await respond([200, 'text', { 'X-Extra': 'yes' }])).toMatchObject({
      extra: 'yes',
    });
  });
});

describe('createRouter', () => {
  const createApp = () => {
    const app = impress();
    app.use(before());
    const things = createRouter();
    things.get(
      '/:id',
      {
        params: type({ id: 'string.numeric.parse' }),
        query: type({ 'q?': 'string | string[]' }),
        response: type({ id: 'number' }),
      },
      function getThing(req) {
        return { id: req.params.id, q: req.query.q, method: req.method };
      },
    );
    things.post(
      '/',
      { request: type({ name: 'string' }), successStatus: 201 },
      (req) => ({ name: req.body.name }),
    );
    things.put('/:id', {}, (req) => [200, { put: req.params.id }]);
    things.patch('/:id', {}, (req) => ({ patch: req.params.id }));
    things.delete('/:id', {}, () => 204);

    const api = createRouter();
    let mounted = 0;
    api.use(async (c, next) => {
      c.header('X-All', 'yes');
      await next();
    });
    api.use('/things/', async (c, next) => {
      mounted++;
      await next();
    });
    api.use('/things', things);
    api.use(createRouter().get('/plain', {}, () => 'plain'));
    api.use(notFound());
    app.route('/api', api.getRouter());
    app.notFound(notFound());
    app.onError(errorHandler({ onError: () => {} }));
    return { app, mounted: () => mounted };
  };

  test('validates and converts params, query and body', async () => {
    const { app, mounted } = createApp();
    const client = await createTestClient(app);

    const response = await client.get('/api/things/7?q=a&q=b');
    expect(response.status).toBe(200);
    expect(response.headers.get('x-all')).toBe('yes');
    expect(response.jsonData).toEqual({ id: 7, q: ['a', 'b'], method: 'GET' });
    expect(mounted()).toBe(1);

    await expect(client.get('/api/things/seven')).resolves.toMatchObject({
      status: 400,
    });
    await expect(
      client.post('/api/things', { body: JSON.stringify({}) }),
    ).resolves.toMatchObject({ status: 400 });
    await expect(
      client.get('/api/things/7?q=a', { headers: {} }),
    ).resolves.toMatchObject({ jsonData: { q: 'a' } });
    await expect(
      client.post('/api/things', { body: JSON.stringify({ name: 'a' }) }),
    ).resolves.toMatchObject({ status: 201, jsonData: { name: 'a' } });
    await expect(client.put('/api/things/1')).resolves.toMatchObject({
      jsonData: { put: '1' },
    });
    await expect(client.patch('/api/things/1')).resolves.toMatchObject({
      jsonData: { patch: '1' },
    });
    await expect(client.delete('/api/things/1')).resolves.toMatchObject({
      status: 204,
    });
    await expect(client.get('/api/plain')).resolves.toMatchObject({
      status: 200,
    });
    await expect(client.get('/api/missing')).resolves.toMatchObject({
      status: 404,
    });
    await expect(client.get('/missing')).resolves.toMatchObject({
      status: 404,
    });
  });

  test('the routes are found with their full paths', () => {
    const { app } = createApp();
    expect(
      parseRoutes(app).map(({ method, path, body, successStatus }) => ({
        method,
        path,
        body: body != null,
        successStatus,
      })),
    ).toEqual([
      {
        method: 'GET',
        path: '/api/things/:id',
        body: false,
        successStatus: null,
      },
      { method: 'POST', path: '/api/things', body: true, successStatus: 201 },
      {
        method: 'PUT',
        path: '/api/things/:id',
        body: false,
        successStatus: null,
      },
      {
        method: 'PATCH',
        path: '/api/things/:id',
        body: false,
        successStatus: null,
      },
      {
        method: 'DELETE',
        path: '/api/things/:id',
        body: false,
        successStatus: null,
      },
      { method: 'GET', path: '/api/plain', body: false, successStatus: null },
    ]);
    const router = createRouter().get('/x', {}, () => 1);
    expect(parseRoutes(router)).toMatchObject([{ method: 'GET', path: '/x' }]);
  });
});

describe('impress', () => {
  test('health, start and stop', async () => {
    const healthCheck = vi.fn(async () => ({ db: 'ok' }));
    const app = impress({ healthCheck });
    const client = await createTestClient(app, { retryOn: () => () => false });

    await expect(client.get('/health')).resolves.toMatchObject({
      jsonData: { status: 'ok', type: 'ready', meta: { db: 'ok' } },
    });
    await expect(client.get('/health/live')).resolves.toMatchObject({
      jsonData: { type: 'live' },
    });
    await expect(client.get('/health?type=live')).resolves.toMatchObject({
      jsonData: { type: 'live' },
    });
    await expect(client.get('/health/dead')).resolves.toMatchObject({
      status: 400,
    });
    healthCheck.mockRejectedValueOnce(new Error('down'));
    await expect(client.get('/health')).resolves.toMatchObject({ status: 503 });

    await app.start();
    try {
      const response = await fetch(`http://localhost:${app.port}/health`);
      expect(response.status).toBe(200);
    } finally {
      await app.stop();
    }
  });
});

describe('before', () => {
  const createApp = (options: Parameters<typeof before>[0] = {}) => {
    const app = impress();
    app.use(before(options));
    app.get('/info', (c) =>
      c.json({
        requestId: useRequestId(),
        nonce: useCspNonce(),
      }),
    );
    app.get('/raw', () => new Response('raw'));
    const routed = createRouter().get(
      '/raw',
      {},
      () =>
        new Response('raw', {
          status: 203,
          headers: { 'Set-Cookie': 'own=1' },
        }),
    );
    app.route('/routed', routed.getRouter());
    app.get('/never', () => new Promise<Response>(() => {}));
    app.get('/src/file.ts', (c) => c.text('source'));
    app.get('/csrf', (c) => c.json({ token: generateCsrfToken(c) }));
    app.post('/write', (c) => c.json({ ok: true }));
    app.onError(errorHandler({ onError: () => {} }));
    return app;
  };

  test('request id, nonce, cookies and security headers', async () => {
    const app = createApp({
      cspDirectives: (directives) => ({
        ...directives,
        'img-src': ["'self'", () => 'https://images.example.com'],
      }),
    });
    const response = await fetchApp(app)('http://localhost/info', {
      headers: { 'X-Request-ID': 'abc' },
    });
    const body = await response.json();
    expect(body.requestId).toBe('abc');
    const csp = response.headers.get('content-security-policy')!;
    expect(csp).toContain(`'nonce-${body.nonce}'`);
    expect(csp).toContain("img-src 'self' https://images.example.com");
    expect(response.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect(response.headers.get('set-cookie')).toMatch(/^aid=/);

    // The security headers reach a Response a handler makes itself too
    const raw = await fetchApp(app)('http://localhost/raw', {
      headers: { cookie: 'aid=known' },
    });
    expect(raw.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect(raw.headers.get('set-cookie')).toBeNull();

    // From a route of createRouter(), the cookies too
    const routed = await fetchApp(app)('http://localhost/routed/raw');
    expect(await routed.text()).toBe('raw');
    expect(routed.status).toBe(203);
    expect(routed.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect(routed.headers.getSetCookie()).toEqual(
      expect.arrayContaining(['own=1', expect.stringMatching(/^aid=/)]),
    );
  });

  test('without Node, and with everything off', async () => {
    const app = createApp({
      anonymousCookie: false,
      securityHeaders: false,
      logRequestStart: false,
      allowUnsafeInlineScripts: true,
    });
    const response = await app.request('/info');
    expect(response.headers.get('x-frame-options')).toBeNull();
    expect(response.headers.get('set-cookie')).toBeNull();
    expect((await app.request('/src/file.ts')).status).toBe(200);
    expect(await (await app.request('/analytics.js')).text()).toContain(
      'no-op',
    );
  });

  test('CSRF', async () => {
    const app = createApp({ csrf: true });
    const client = await createTestClient(app);
    await expect(client.post('/write')).resolves.toMatchObject({ status: 403 });
    const { token } = (await client.get('/csrf')).jsonData as {
      token: string;
    };
    await expect(
      client.post('/write', { headers: { 'X-CSRF-Token': token } }),
    ).resolves.toMatchObject({ status: 200 });

    const exempt = await createTestClient(
      createApp({ csrf: { exempt: (req) => req.path === '/write' } }),
    );
    await expect(exempt.post('/write')).resolves.toMatchObject({
      status: 200,
    });
  });

  test('a client that goes away is logged as aborted', async () => {
    const controller = new AbortController();
    const request = fetchApp(createApp())('http://localhost/never', {
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 10);
    await expect(request).rejects.toThrow();
  });
});

describe('errorHandler', () => {
  test('logs with the default, and sends problem JSON', async () => {
    const app = new Hono();
    app.get('/', () => {
      throw BadRequest('nope');
    });
    app.onError(errorHandler());
    const response = await app.request('/');
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ detail: 'Invalid Params' });
  });
});

describe('rateLimit', () => {
  test('by IP, and by body', async () => {
    const redis = createRedis();
    await redis.connect();
    try {
      const byIp = rateLimit(redis, {
        namespace: `hono-ip-${crypto.randomUUID()}`,
        max: 1,
      });
      const byEmail = rateLimit(redis, {
        namespace: `hono-email-${crypto.randomUUID()}`,
        max: 1,
        getKey: (req) => String(req.body.email),
      });
      const app = impress();
      app.get('/ip', byIp, (c) => c.text('ok'));
      app.post('/email', byEmail, (c) => c.text('ok'));
      app.onError(errorHandler({ onError: () => {} }));
      const call = fetchApp(app);

      expect((await call('http://localhost/ip')).status).toBe(200);
      const limited = await call('http://localhost/ip');
      expect(limited.status).toBe(429);
      expect(limited.headers.get('retry-after')).toBeTruthy();

      expect(
        (await call('http://localhost/email', json({ email: 'a' }))).status,
      ).toBe(200);
      expect(
        (await call('http://localhost/email', json({ email: 'b' }))).status,
      ).toBe(200);
      expect(
        (await call('http://localhost/email', json({ email: 'a' }))).status,
      ).toBe(429);

      // Without Node there is no IP address, so all share one key
      const noIp = new Hono();
      noIp.get('/', byIp, (c) => c.text('ok'));
      noIp.onError(errorHandler({ onError: () => {} }));
      expect((await noIp.request('/')).status).toBe(200);
      expect((await noIp.request('/')).status).toBe(429);

      await byEmail.clear('a');
      expect(
        (await call('http://localhost/email', json({ email: 'a' }))).status,
      ).toBe(200);
      expect(await byIp.clearAll()).toBe(2);
    } finally {
      await redis.close();
    }
  });
});

describe('withTransaction', () => {
  const run = async (
    transaction: (fn: () => Promise<void>) => Promise<void>,
    status = 200,
  ) => {
    const app = new Hono();
    app.use(withTransaction({ transaction }));
    app.get('/', (c) => c.json({ ok: true }, status as 200));
    app.onError(errorHandler({ onError: () => {} }));
    const response = await app.request('/');
    return response.status;
  };

  test('a success is sent after the commit', async () => {
    const order: string[] = [];
    const status = await run(async (fn) => {
      await fn();
      order.push('commit');
    });
    expect(status).toBe(200);
    expect(order).toEqual(['commit']);
  });

  test('an error status rolls back, and is sent', async () => {
    let rolledBack = false;
    const status = await run(async (fn) => {
      try {
        await fn();
      } catch (error) {
        rolledBack = true;
        throw error;
      }
    }, 409);
    expect(status).toBe(409);
    expect(rolledBack).toBe(true);
  });

  test('failed onCommit() hooks still send the response', async () => {
    const status = await run(async (fn) => {
      await fn();
      throw new CommitHookError([new Error('hook')]);
    });
    expect(status).toBe(200);
  });

  test('a failed commit sends the error instead', async () => {
    const status = await run(async (fn) => {
      await fn();
      throw new Error('commit failed');
    });
    expect(status).toBe(500);
  });
});

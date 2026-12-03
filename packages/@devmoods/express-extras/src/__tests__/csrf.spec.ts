import { overrideConfig } from '@devmoods/config';
import cookieParser from 'cookie-parser';
import express, { type RequestHandler } from 'express';

import {
  assertCsrfConfig,
  csrf,
  generateCsrfToken,
  useCsrfOptions,
} from '../csrf.js';
import { errorHandler } from '../errors.js';
import { impress } from '../listen.js';
import {
  after,
  before,
  type BeforeMiddlewareOptions,
  route,
} from '../middleware.js';
import { createTestClient } from '../vitest/index.js';

const testCookieName = 'Test-cookie-name';

const createApp = (overwriteCsrf: boolean = false) => {
  const app = express();
  app.use(
    before({
      csrf: {
        sessionIdentifier: (req) => req.headers['authorization'] ?? '',
        cookieName: testCookieName,
        exempt: (req) => req.path === '/',
      },
    }),
  );

  app.get(
    '/',
    route((req, res) => {
      const token = generateCsrfToken(req, res, { overwrite: overwriteCsrf });
      return { token };
    }),
  );

  app.get(
    '/resource',
    route(() => {
      return [200, {}];
    }),
  );

  app.post(
    '/',
    route(() => {
      return [201, {}];
    }),
  );

  app.post(
    '/w',
    route(() => {
      return [201, {}];
    }),
  );

  app.use(after());
  app.use(errorHandler());

  return app;
};

test('csrf', async () => {
  const app = createApp();
  const client = await createTestClient(app);

  let response = await client.post('/');
  expect(response.status).toEqual(201);

  response = await client.post('/w');
  await expect(response).toMatchResponse(403, {
    detail: 'Missing CSRF cookie',
    status: 403,
    title: 'Forbidden',
    type: '/api/problems/forbidden',
  });

  response = await client.get('/resource');
  await expect(response).toMatchResponse(200);

  response = await client.get('/');
  expect(response.status).toEqual(200);
  const csrfToken = (response.jsonData as any)?.token;
  expect(csrfToken).toBeDefined();

  const cookies = await client.cookieJar.getCookies(response.url);
  expect(cookies.find((c) => c.key === testCookieName)?.path).toEqual('/');

  response = await client.post('/w');
  await expect(response).toMatchResponse(403, {
    detail: 'Missing CSRF token',
    status: 403,
    title: 'Forbidden',
    type: '/api/problems/forbidden',
  });

  response = await client.post('/w', {
    headers: {
      'X-CSRF-Token': 'fuck',
    },
  });
  await expect(response).toMatchResponse(
    403,
    expect.objectContaining({
      detail: 'CSRF token mismatch',
    }),
  );

  response = await client.post('/w', {
    headers: {
      'X-CSRF-Token': csrfToken,
    },
  });
  await expect(response).toMatchResponse(201);

  // await client.cookieJar.removeAllCookies();
  await client.cookieJar.setCookie(
    `${testCookieName}=invalid; Path=/; HttpOnly; SameSite=Strict`,
    response.url,
  );
  await expect(
    client.post('/w', {
      headers: {
        'X-CSRF-Token': csrfToken,
      },
    }),
  ).resolves.toMatchResponse(
    403,
    expect.objectContaining({
      detail: 'Invalid CSRF token format',
    }),
  );
  await expect(client.get('/')).resolves.toMatchResponse(
    403,
    expect.objectContaining({ detail: 'Invalid CSRF token' }),
  );

  await client.cookieJar.setCookie(
    `${testCookieName}=invalid|invalid-hash; Path=/; HttpOnly; SameSite=Strict`,
    response.url,
  );
  await expect(
    client.post('/w', {
      headers: {
        'X-CSRF-Token': csrfToken,
      },
    }),
  ).resolves.toMatchResponse(
    403,
    expect.objectContaining({
      detail: 'CSRF token mismatch',
    }),
  );
  await expect(client.get('/')).resolves.toMatchResponse(
    403,
    expect.objectContaining({ detail: 'Invalid CSRF token' }),
  );
});

test('csrf unique', async () => {
  const app = createApp();
  const numAgents = 6;

  const tokens = await Promise.all(
    Array.from({ length: numAgents }).map(() =>
      createTestClient(app)
        .then((client) => client.get('/'))
        .then((r) => (r.jsonData as any).token),
    ),
  );

  expect(tokens.length).toEqual(numAgents);
  expect(new Set(tokens).size).toEqual(numAgents);
});

test.each([true, false])(
  'csrf same agent (overwrite=%s)',
  async (overwrite) => {
    const app = createApp(overwrite);
    const numRequests = 6;

    const client = await createTestClient(app);

    const tokens = [];
    for (let i = 0; i < numRequests; i++) {
      const token = await client
        .get('/')
        .then((r) => (r.jsonData as any).token);
      tokens.push(token);
    }

    expect(tokens.length).toEqual(numRequests);
    expect(new Set(tokens).size).toEqual(overwrite ? numRequests : 1);
  },
);

test('csrf request identifier', async () => {
  const app = createApp();

  const client = await createTestClient(app);

  let response = await client.get('/', {
    headers: {
      Authorization: '123',
    },
  });
  await expect(response).toMatchResponse(
    200,
    expect.objectContaining({ token: expect.any(String) }),
  );
  const csrfToken = (response.jsonData as any)?.token;

  response = await client.post('/w', {
    headers: {
      'X-CSRF-Token': csrfToken,
    },
  });

  await expect(response).toMatchResponse(
    403,
    expect.objectContaining({
      detail: 'Invalid CSRF token',
    }),
  );

  response = await client.post('/w', {
    headers: {
      Authorization: '123',
      'X-CSRF-Token': csrfToken,
    },
  });
  await expect(response).toMatchResponse(201);
});

test.each(['production', 'development'])(
  'csrf cookie name',
  async (nodeEnv) => {
    const resetConfig = overrideConfig({
      NODE_ENV: nodeEnv,
      CI: false,
    });

    const app = impress();
    app.use(before({ csrf: true }));
    app.get(
      '/',
      route(() => {
        return useCsrfOptions();
      }),
    );
    app.get(
      '/posts',
      csrf({
        exempt: () => true,
        cookieName: 'custom-cookie-name',
      }),
      route(async () => {
        return useCsrfOptions();
      }),
    );
    const client = await createTestClient(app);

    await expect(client.get('/')).resolves.toMatchResponse(200, {
      cookieName:
        nodeEnv === 'production'
          ? '__Host-devmoods.x-csrf-token'
          : 'devmoods.x-csrf-token',
      exempt: false,
      sessionIdentifier: '',
    });

    await expect(client.get('/posts')).resolves.toMatchResponse(200, {
      cookieName: 'custom-cookie-name',
      exempt: true,
      sessionIdentifier: '',
    });

    resetConfig();
  },
);

describe('before({ csrf }) protects all handlers after it', () => {
  const missingCookie = expect.objectContaining({
    detail: 'Missing CSRF cookie',
  });

  const createPlainApp = (options: BeforeMiddlewareOptions) => {
    const app = express();
    const handled = vi.fn<RequestHandler>((req, res) => {
      res.json({ handled: true });
    });

    app.use(before(options));
    app.get('/csrf', (req, res) => {
      res.json({ token: generateCsrfToken(req, res) });
    });
    app.all('/plain', handled);
    const router = express.Router();
    router.all('/nested', handled);
    app.use('/router', router);
    app.use('/middleware', handled);
    app.use(after());
    app.use(errorHandler());

    return { app, handled };
  };

  test.each(['/plain', '/router/nested', '/middleware'])(
    'unsafe methods %s',
    async (path) => {
      const { app, handled } = createPlainApp({ csrf: true });
      const client = await createTestClient(app);

      for (const send of [
        client.post,
        client.put,
        client.patch,
        client.delete,
      ]) {
        const response = await send(path);
        await expect(response).toMatchResponse(403, missingCookie);
        expect(response.headers.get('content-security-policy')).toBeTruthy();
      }
      expect(handled).not.toHaveBeenCalled();

      await expect(client.get(path)).resolves.toMatchResponse(200);

      const { jsonData } = await client.get<{ token: string }>('/csrf');
      await expect(client.post(path)).resolves.toMatchResponse(403);
      await expect(
        client.post(path, { headers: { 'X-CSRF-Token': jsonData!.token } }),
      ).resolves.toMatchResponse(200, { handled: true });
      expect(handled).toHaveBeenCalledTimes(2);
    },
  );

  test('exempt', async () => {
    const { app, handled } = createPlainApp({
      csrf: { exempt: (req) => req.path === '/plain' },
    });
    const client = await createTestClient(app);

    await expect(client.post('/plain')).resolves.toMatchResponse(200);
    await expect(client.post('/router/nested')).resolves.toMatchResponse(
      403,
      missingCookie,
    );
    expect(handled).toHaveBeenCalledTimes(1);
  });

  test('exempt that is not true', async () => {
    const { app, handled } = createPlainApp({
      csrf: { exempt: (async () => false) as any },
    });
    const client = await createTestClient(app);

    await expect(client.post('/plain')).resolves.toMatchResponse(403);
    expect(handled).not.toHaveBeenCalled();
  });

  test('exempt: true throws, it would come too late on a route', () => {
    expect(() => csrf({ exempt: true as any })).toThrow(TypeError);
    expect(() => before({ csrf: { exempt: true as any } })).toThrow(
      '`exempt` must be a function',
    );
  });

  test('route() checks again when the method is changed', async () => {
    const app = express();
    app.use(before({ csrf: true }));
    app.use((req, res, next) => {
      req.method = 'POST';
      next();
    });
    app.post(
      '/',
      route(() => 201),
    );
    app.use(errorHandler());
    const client = await createTestClient(app);

    await expect(client.get('/')).resolves.toMatchResponse(403, missingCookie);
  });
});

test('csrf() protects the plain handlers after it', async () => {
  const app = express();
  app.use(before());
  app.post('/open', (req, res) => void res.sendStatus(204));
  app.use(csrf());
  app.post('/protected', (req, res) => void res.sendStatus(204));
  app.use(errorHandler());
  const client = await createTestClient(app);

  await expect(client.post('/open')).resolves.toMatchResponse(204);
  await expect(client.post('/protected')).resolves.toMatchResponse(403);
});

test('csrf() without before()', async () => {
  const app = express();
  app.use(cookieParser(), csrf());
  app.post('/', (req, res) => void res.sendStatus(204));
  app.use(errorHandler());
  const client = await createTestClient(app);

  await expect(client.post('/')).resolves.toMatchResponse(403);
});

test('csrf() without before() keeps custom options for generateCsrfToken()', async () => {
  const app = express();
  app.use(
    cookieParser(),
    csrf({
      cookieName: 'standalone-csrf',
      sessionIdentifier: (req) => req.headers['authorization'] ?? '',
    }),
  );
  app.get(
    '/token',
    route((req, res) => ({ token: generateCsrfToken(req, res) })),
  );
  app.post(
    '/write',
    route(() => 204),
  );
  app.use(errorHandler());

  const client = await createTestClient(app);
  const res = await client.get<{ token: string }>('/token', {
    headers: { Authorization: 'sess-1' },
  });
  await expect(res).toMatchResponse(200);
  const cookies = await client.cookieJar.getCookies(res.url);
  expect(cookies.find((c) => c.key === 'standalone-csrf')).toBeDefined();

  await expect(
    client.post('/write', {
      headers: {
        Authorization: 'sess-1',
        'X-CSRF-Token': res.jsonData!.token,
      },
    }),
  ).resolves.toMatchResponse(204);
  await expect(
    client.post('/write', {
      headers: {
        Authorization: 'sess-2',
        'X-CSRF-Token': res.jsonData!.token,
      },
    }),
  ).resolves.toMatchResponse(403);
});

test('csrf() without cookieParser() returns 403 instead of throwing TypeError', async () => {
  const app = express();
  app.use(csrf());
  app.get('/token', (req, res) => {
    res.json({ token: generateCsrfToken(req, res) });
  });
  app.post('/write', (_req, res) => void res.sendStatus(204));
  app.use(errorHandler());

  const client = await createTestClient(app);
  await expect(client.post('/write')).resolves.toMatchResponse(
    403,
    expect.objectContaining({ detail: 'Missing CSRF cookie' }),
  );
  await expect(client.get('/token')).resolves.toMatchResponse(200, {
    token: expect.any(String),
  });
});

test('csrf rejects cross-session framing forgery and extra cookie segments', async () => {
  const app = createApp();
  const client = await createTestClient(app);

  // Get a valid cookie for sessionIdentifier "12"
  const res = await client.get<{ token: string }>('/', {
    headers: { Authorization: '12' },
  });
  const token = res.jsonData!.token;
  const cookies = await client.cookieJar.getCookies(res.url);
  const rawCookie = decodeURIComponent(
    cookies.find((c) => c.key === testCookieName)!.value,
  );
  const [, hash] = rawCookie.split('|');

  // With unframed `${sessionIdentifier}${token}${secret}`, shifting "2"
  // from sessionIdentifier "12" onto the token would collide with session "1".
  await client.cookieJar.setCookie(
    `${testCookieName}=2${token}|${hash}; Path=/; HttpOnly`,
    res.url,
  );
  await expect(
    client.post('/w', {
      headers: { Authorization: '1', 'X-CSRF-Token': `2${token}` },
    }),
  ).resolves.toMatchResponse(
    403,
    expect.objectContaining({ detail: 'Invalid CSRF token' }),
  );

  // Extra `|` segments are rejected as invalid format
  await client.cookieJar.setCookie(
    `${testCookieName}=${token}|${hash}|extra; Path=/; HttpOnly`,
    res.url,
  );
  await expect(
    client.post('/w', {
      headers: { Authorization: '12', 'X-CSRF-Token': token },
    }),
  ).resolves.toMatchResponse(
    403,
    expect.objectContaining({ detail: 'Invalid CSRF token format' }),
  );
  await expect(
    client.get('/', { headers: { Authorization: '12' } }),
  ).resolves.toMatchResponse(
    403,
    expect.objectContaining({ detail: 'Invalid CSRF token' }),
  );

  // Same-length wrong token exercises constant-time equality mismatch path
  const wrongSameLength = `${token[0] === 'a' ? 'b' : 'a'}${token.slice(1)}`;
  await client.cookieJar.setCookie(
    `${testCookieName}=${token}|${hash}; Path=/; HttpOnly`,
    res.url,
  );
  await expect(
    client.post('/w', {
      headers: { Authorization: '12', 'X-CSRF-Token': wrongSameLength },
    }),
  ).resolves.toMatchResponse(
    403,
    expect.objectContaining({ detail: 'CSRF token mismatch' }),
  );
});

test('generateCsrfToken sets Secure in production and for __Host-/__Secure- cookies', async () => {
  for (const { nodeEnv, ci, cookieName, expectSecure } of [
    { nodeEnv: 'production', ci: false, expectSecure: true },
    { nodeEnv: 'production', ci: true, expectSecure: true },
    { nodeEnv: 'development', ci: false, expectSecure: false },
    {
      nodeEnv: 'development',
      ci: false,
      cookieName: '__Secure-custom.csrf',
      expectSecure: true,
    },
  ]) {
    vi.stubEnv('NODE_ENV', nodeEnv);
    const resetConfig = overrideConfig({ NODE_ENV: nodeEnv, CI: ci });
    try {
      const app = express();
      app.use(before({ csrf: cookieName ? { cookieName } : true }));
      app.get(
        '/csrf',
        route((req, res) => ({ token: generateCsrfToken(req, res) })),
      );

      const client = await createTestClient(app);
      const res = await client.get('/csrf');
      const expectedName = cookieName ?? 'devmoods.x-csrf-token';
      const setCookie = res.headers
        .getSetCookie()
        .find((c) => c.includes(expectedName))!;
      expect(setCookie.includes('Secure')).toBe(expectSecure);
    } finally {
      resetConfig();
      vi.unstubAllEnvs();
    }
  }
});

test('assertCsrfConfig() makes start() fail without CSRF_SECRET', async () => {
  expect(() => assertCsrfConfig()).not.toThrow();

  const resetConfig = overrideConfig({ CSRF_SECRET: '' });
  try {
    const server = impress({ onStart: assertCsrfConfig });
    await expect(server.start()).rejects.toThrow('CSRF_SECRET is not set');
  } finally {
    resetConfig();
  }
});

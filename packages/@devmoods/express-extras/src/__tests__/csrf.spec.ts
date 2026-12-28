import { createServer } from 'node:http';
import { connect } from 'node:net';

import { overrideConfig } from '@devmoods/config';
import cookieParser from 'cookie-parser';

import {
  assertCsrfConfig,
  csrf,
  generateCsrfToken,
  setCsrfOptions,
  useCsrfOptions,
} from '../csrf.js';
import { errorHandler } from '../errors.js';
import { type RequestHandler } from '../http/types.js';
import { impress } from '../listen.js';
import { getLogger } from '../logger.js';
import {
  after,
  before,
  type BeforeMiddlewareOptions,
  route,
} from '../middleware.js';
import { createRouter } from '../router.js';
import { createTestClient } from '../vitest/index.js';

const testCookieName = 'Test-cookie-name';

const createApp = (overwriteCsrf: boolean = false) => {
  const app = createRouter();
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
    code: 'csrf_token',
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
    code: 'csrf_token',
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
      strategy: 'double-submit',
      trustedOrigins: [],
      cookieName:
        nodeEnv === 'production'
          ? '__Host-devmoods.x-csrf-token'
          : 'devmoods.x-csrf-token',
      exempt: false,
      sessionIdentifier: '',
    });

    await expect(client.get('/posts')).resolves.toMatchResponse(200, {
      strategy: 'double-submit',
      trustedOrigins: [],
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
    const app = createRouter();
    const handled = vi.fn<RequestHandler>((req, res) => {
      res.json({ handled: true });
    });

    app.use(before(options));
    app.get('/csrf', (req, res) => {
      res.json({ token: generateCsrfToken(req, res) });
    });
    app.all('/plain', handled);
    const router = createRouter();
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
    const app = createRouter();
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
  const app = createRouter();
  app.use(before());
  app.post('/open', (req, res) => void res.status(204).end());
  app.use(csrf());
  app.post('/protected', (req, res) => void res.status(204).end());
  app.use(errorHandler());
  const client = await createTestClient(app);

  await expect(client.post('/open')).resolves.toMatchResponse(204);
  await expect(client.post('/protected')).resolves.toMatchResponse(403);
});

test('csrf() without before()', async () => {
  const app = createRouter();
  app.use(cookieParser(), csrf());
  app.post('/', (req, res) => void res.status(204).end());
  app.use(errorHandler());
  const client = await createTestClient(app);

  await expect(client.post('/')).resolves.toMatchResponse(403);
});

test('csrf() without before() keeps custom options for generateCsrfToken()', async () => {
  const app = createRouter();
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
  const app = createRouter();
  app.use(csrf());
  app.get('/token', (req, res) => {
    res.json({ token: generateCsrfToken(req, res) });
  });
  app.post('/write', (_req, res) => void res.status(204).end());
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

test('csrf refuses a sessionIdentifier with a lone surrogate', async () => {
  // As UTF-8, both are U+FFFD, so the two sessions would share their tokens
  const sessions: Record<string, string> = { a: '\uD800', b: '\uDC00' };
  const app = createRouter();
  app.use(
    before({
      csrf: {
        sessionIdentifier: (req) => sessions[String(req.headers['x-session'])],
        exempt: (req) => req.method === 'GET',
      },
    }),
  );
  app.get(
    '/',
    route((req, res) => ({ token: generateCsrfToken(req, res) })),
  );
  app.post(
    '/',
    route(() => [201, {}]),
  );
  const errors: Error[] = [];
  app.use(after());
  app.use(errorHandler({ onError: (error) => errors.push(error) }));
  const client = await createTestClient(app);

  await expect(
    client.get('/', { headers: { 'X-Session': 'a' } }),
  ).resolves.toMatchResponse(500);
  expect(errors).toEqual([
    new TypeError('csrf: sessionIdentifier has a lone surrogate'),
  ]);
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
      const app = createRouter();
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

describe("strategy: 'fetch-metadata'", () => {
  const trusted = 'https://app.example.com';
  const crossOrigin = expect.objectContaining({
    detail: 'Cross-origin request',
  });

  const createFetchMetadataApp = (options: BeforeMiddlewareOptions = {}) => {
    const app = createRouter();
    app.use(
      before({
        csrf: {
          strategy: 'fetch-metadata',
          trustedOrigins: [trusted],
          exempt: (req) => req.path === '/hook',
        },
        ...options,
      }),
    );
    app.all(
      '/w',
      route(() => [201, {}]),
    );
    app.post('/plain', (req, res) => void res.status(204).end());
    app.post('/hook', (req, res) => void res.status(204).end());
    app.get(
      '/csrf',
      route((req, res) => ({ token: generateCsrfToken(req, res) })),
    );
    app.use(after());
    app.use(errorHandler());
    return app;
  };

  // OWN is the origin of the test server, PUBLIC is PUBLIC_URL.
  test.each([
    { site: undefined, origin: undefined, status: 201 },
    { site: 'same-origin', origin: undefined, status: 201 },
    { site: 'same-origin', origin: 'OWN', status: 201 },
    { site: 'none', origin: undefined, status: 201 },
    // The browser says it is the same origin, so the Origin is not read.
    { site: 'same-origin', origin: 'https://evil.example', status: 201 },
    { site: 'same-site', origin: undefined, status: 403 },
    { site: 'same-site', origin: 'https://evil.example.com', status: 403 },
    { site: 'cross-site', origin: undefined, status: 403 },
    { site: 'cross-site', origin: 'https://evil.example', status: 403 },
    { site: 'cross-site', origin: 'OWN', status: 403 },
    { site: 'unknown', origin: undefined, status: 403 },
    { site: 'same-site', origin: trusted, status: 201 },
    { site: 'cross-site', origin: trusted, status: 201 },
    { site: undefined, origin: trusted, status: 201 },
    { site: undefined, origin: 'OWN', status: 201 },
    { site: undefined, origin: 'PUBLIC', status: 201 },
    { site: undefined, origin: 'https://evil.example', status: 403 },
    { site: undefined, origin: 'null', status: 403 },
    { site: undefined, origin: `${trusted}/`, status: 403 },
    { site: undefined, origin: 'https://OWN_HOST', status: 403 },
  ])(
    'Sec-Fetch-Site: $site, Origin: $origin gives $status',
    async ({ site, origin, status }) => {
      const app = createFetchMetadataApp();
      const client = await createTestClient(app);
      const { origin: own, host: ownHost } = new URL(
        (await client.get('/w')).url,
      );
      const headers: Record<string, string> = {};
      if (site) {
        headers['Sec-Fetch-Site'] = site;
      }
      if (origin) {
        headers['Origin'] = origin
          .replace('OWN_HOST', ownHost)
          .replace('OWN', own)
          .replace('PUBLIC', 'http://localhost:3000');
      }

      // A cookie or a Bearer token does not change the result.
      for (const credentials of [
        {},
        { Cookie: 'session=abc' },
        { Authorization: 'Bearer abc' },
      ]) {
        for (const send of [
          client.post,
          client.put,
          client.patch,
          client.delete,
        ]) {
          await expect(
            send('/w', { headers: { ...headers, ...credentials } }),
          ).resolves.toMatchResponse(status, status === 403 ? crossOrigin : {});
        }

        await expect(
          client.post('/plain', { headers: { ...headers, ...credentials } }),
        ).resolves.toMatchResponse(status === 201 ? 204 : 403);
      }

      // Safe methods and exempt requests are never checked.
      await expect(client.get('/w', { headers })).resolves.toMatchResponse(201);
      await expect(client.post('/hook', { headers })).resolves.toMatchResponse(
        204,
      );
    },
  );

  test('needs no CSRF_SECRET, cookie or token', async () => {
    const resetConfig = overrideConfig({ CSRF_SECRET: '' });
    try {
      const client = await createTestClient(createFetchMetadataApp());
      const response = await client.post('/w', {
        headers: { 'Sec-Fetch-Site': 'same-origin' },
      });

      await expect(response).toMatchResponse(201);
      expect(
        response.headers.getSetCookie().filter((c) => c.includes('csrf')),
      ).toEqual([]);

      // A /csrf endpoint for old clients gives an empty token.
      const csrfResponse = await client.get('/csrf');

      await expect(csrfResponse).toMatchResponse(200, { token: '' });
      expect(
        csrfResponse.headers.getSetCookie().filter((c) => c.includes('csrf')),
      ).toEqual([]);
      // An old client that still sends a token is not rejected.
      await expect(
        client.post('/w', { headers: { 'X-CSRF-Token': 'old' } }),
      ).resolves.toMatchResponse(201);
    } finally {
      resetConfig();
    }
  });

  test.each([
    ['Origin', { Origin: 'https://evil.example' }],
    ['Sec-Fetch-Site', { 'Sec-Fetch-Site': 'cross-site' }],
  ])(
    'hides a temporary token in the path when it logs a wrong %s',
    async (_, headers) => {
      const warn = vi.spyOn(getLogger('csrf'), 'warn');
      const client = await createTestClient(createFetchMetadataApp());
      const token = Buffer.from('{"payload":{"v":"1"}}').toString('base64url');

      await expect(
        client.post(`/invites/${token}/accept`, { headers }),
      ).resolves.toMatchResponse(403);

      expect(warn).toHaveBeenLastCalledWith(
        expect.stringMatching(/^CSRF: /),
        expect.objectContaining({ path: '/invites/[redacted]/accept' }),
      );
    },
  );

  test('logs the expected and the received origin', async () => {
    const warn = vi.spyOn(getLogger('csrf'), 'warn');
    const client = await createTestClient(createFetchMetadataApp());

    await expect(
      client.post('/w', { headers: { Origin: 'https://evil.example' } }),
    ).resolves.toMatchResponse(403);
    expect(warn).toHaveBeenLastCalledWith('CSRF: Origin does not match', {
      method: 'POST',
      path: '/w',
      origin: 'https://evil.example',
      expected: ['http://localhost:3000', 'http://localhost'],
      trustedOrigins: [trusted],
    });

    await expect(
      client.post('/w', {
        headers: { 'Sec-Fetch-Site': 'cross-site', Origin: 'https://x.test' },
      }),
    ).resolves.toMatchResponse(403);
    expect(warn).toHaveBeenLastCalledWith(
      'CSRF: cross-origin request rejected',
      {
        method: 'POST',
        path: '/w',
        secFetchSite: 'cross-site',
        origin: 'https://x.test',
        trustedOrigins: [trusted],
      },
    );
  });

  test('reads the request origin with trust proxy', async () => {
    const headers = {
      Origin: 'https://proxied.example',
      'X-Forwarded-Proto': 'https',
      'X-Forwarded-Host': 'proxied.example',
    };

    const app = createFetchMetadataApp();
    let client = await createTestClient(app);

    await expect(client.post('/w', { headers })).resolves.toMatchResponse(403);

    app.setTrustProxy(true);
    client = await createTestClient(app);

    await expect(client.post('/w', { headers })).resolves.toMatchResponse(201);
  });

  test.each(['', 'not a url', 'file:///tmp'])(
    'skips a PUBLIC_URL of %j',
    async (publicUrl) => {
      const resetConfig = overrideConfig({ PUBLIC_URL: publicUrl });
      const warn = vi.spyOn(getLogger('csrf'), 'warn');
      try {
        const client = await createTestClient(createFetchMetadataApp());

        await expect(
          client.post('/w', { headers: { Origin: 'http://localhost:3000' } }),
        ).resolves.toMatchResponse(403);
        expect(warn).toHaveBeenLastCalledWith(
          'CSRF: Origin does not match',
          expect.objectContaining({
            expected: ['http://localhost'],
          }),
        );
      } finally {
        resetConfig();
      }
    },
  );

  test.each([
    ['no Host', ''],
    ['a Host that is not valid', 'Host: a b\r\n'],
  ])('rejects an Origin with %s', async (_, hostHeader) => {
    const resetConfig = overrideConfig({ PUBLIC_URL: '' });
    const warn = vi.spyOn(getLogger('csrf'), 'warn');
    // A real server, to send a request with no Host.
    const client = await createTestClient(
      createServer(createFetchMetadataApp()),
    );
    const port = Number(new URL((await client.get('/w')).url).port);
    try {
      // HTTP/1.0, since Node needs a Host in HTTP/1.1.
      const response = await new Promise<string>((resolve, reject) => {
        const socket = connect(port, 'localhost', () => {
          socket.end(
            `POST /w HTTP/1.0\r\n${hostHeader}Origin: http://evil.example\r\nContent-Length: 0\r\n\r\n`,
          );
        });
        let data = '';
        socket.on('data', (chunk) => (data += chunk));
        socket.on('end', () => resolve(data));
        socket.on('error', reject);
      });

      expect(response).toMatch(/^HTTP\/1\.1 403/);
      expect(warn).toHaveBeenLastCalledWith(
        'CSRF: Origin does not match',
        expect.objectContaining({ expected: [] }),
      );
    } finally {
      resetConfig();
      await client.close();
    }
  });

  test('route() checks again with the same strategy', async () => {
    const app = createRouter();
    app.use(before({ csrf: { strategy: 'fetch-metadata' } }));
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

    const rejected = await client.get('/', {
      headers: { 'Sec-Fetch-Site': 'cross-site' },
    });

    await expect(rejected).toMatchResponse(403, crossOrigin);
    // Not `code: 'csrf_token'`: a new token does not help
    expect(rejected.jsonData).not.toHaveProperty('code');
    await expect(
      client.get('/', { headers: { 'Sec-Fetch-Site': 'same-origin' } }),
    ).resolves.toMatchResponse(201);
  });

  test('csrf() after before() keeps the strategy and the trusted origins', async () => {
    const app = createRouter();
    app.use(
      before({
        csrf: { strategy: 'fetch-metadata', trustedOrigins: [trusted] },
      }),
    );
    app.use(
      '/api',
      csrf({ exempt: () => false }),
      route(() => useCsrfOptions()),
    );
    app.use(
      '/token',
      csrf({ strategy: 'double-submit' }),
      route(() => 201),
    );
    app.use(errorHandler());
    const client = await createTestClient(app);

    await expect(
      client.post('/api', {
        headers: { 'Sec-Fetch-Site': 'cross-site', Origin: trusted },
      }),
    ).resolves.toMatchResponse(
      200,
      expect.objectContaining({
        strategy: 'fetch-metadata',
        trustedOrigins: [trusted],
      }),
    );
    // csrf() can choose the stricter strategy for a part of the app.
    await expect(
      client.post('/token', { headers: { 'Sec-Fetch-Site': 'same-origin' } }),
    ).resolves.toMatchResponse(
      403,
      expect.objectContaining({ detail: 'Missing CSRF cookie' }),
    );
  });

  test('trusted origins are normalized', async () => {
    const app = createRouter();
    app.use(
      before({
        csrf: {
          strategy: 'fetch-metadata',
          trustedOrigins: [
            'https://APP.example.com:443',
            'http://x.test:8080/',
          ],
        },
      }),
    );
    app.get(
      '/',
      route(() => useCsrfOptions()),
    );
    const client = await createTestClient(app);

    await expect(client.get('/')).resolves.toMatchResponse(
      200,
      expect.objectContaining({
        trustedOrigins: ['https://app.example.com', 'http://x.test:8080'],
      }),
    );
  });

  test.each([
    'app.example.com',
    'https://app.example.com/path',
    'https://app.example.com?x=1',
    'https://user@app.example.com',
    'file:///tmp',
    '',
    42,
  ])('throws on the trusted origin %j', (origin) => {
    expect(() =>
      before({
        csrf: { strategy: 'fetch-metadata', trustedOrigins: [origin as any] },
      }),
    ).toThrow('must be scheme://host[:port]');
  });

  test('throws on bad options', () => {
    expect(() => csrf({ strategy: 'origin' as any })).toThrow(
      `csrf: unknown strategy "origin". Use 'double-submit' or 'fetch-metadata'.`,
    );
    expect(() =>
      csrf({ trustedOrigins: 'https://app.example.com' as any }),
    ).toThrow('`trustedOrigins` must be a list of origins.');
  });
});

test('setCsrfOptions() without a strategy uses double-submit', async () => {
  const app = createRouter();
  app.use(before());
  app.use((req, res, next) => {
    setCsrfOptions({ exempt: false, cookieName: 'c', sessionIdentifier: '' });
    next();
  });
  app.get(
    '/',
    route(() => useCsrfOptions()),
  );
  app.use(errorHandler());
  const client = await createTestClient(app);

  await expect(client.get('/')).resolves.toMatchResponse(200, {
    strategy: 'double-submit',
    trustedOrigins: [],
    exempt: false,
    cookieName: 'c',
    sessionIdentifier: '',
  });
});

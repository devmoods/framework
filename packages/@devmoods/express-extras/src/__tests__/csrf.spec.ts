import express from 'express';
import request from 'supertest';

import { csrf, generateCsrfToken } from '../csrf.js';
import { errorHandler } from '../errors.js';
import { after, before, route } from '../middleware.js';
import { createTestClient } from '../vitest/index.js';

const testCookieName = 'Test-cookie-name';

const createApp = (overwriteCsrf: boolean = false) => {
  const app = express();
  app.use(
    before({
      csrf: {
        sessionIdentifier: (req) => req.headers['authorization'] ?? '',
        cookieName: testCookieName,
      },
    }),
  );

  app.get(
    '/',
    csrf({ exempt: true }),
    route((req, res) => {
      const token = generateCsrfToken(req, res, { overwrite: overwriteCsrf });
      return { token };
    }),
  );

  app.post(
    '/',
    csrf({ exempt: true }),
    route(() => {
      return 201;
    }),
  );

  app.post(
    '/w',
    route(() => {
      return 201;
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
  expect(response.status).toBe(201);

  response = await client.post('/w').catch((e) => e.response);
  expect(response).toMatchResponse(403, {
    detail: 'Missing CSRF cookie',
    status: 403,
    title: 'Forbidden',
    type: '/api/problems/forbidden',
  });

  response = await client.get('/');
  expect(response.status).toBe(200);
  const csrfToken = (response.jsonData as any)?.token;
  expect(csrfToken).toBeDefined();

  const cookies = await client.cookieJar.getCookies(response.url);
  expect(cookies.find((c) => c.key === testCookieName)?.path).toEqual('/');

  response = await client.post('/w').catch((e) => e.response);
  expect(response).toMatchResponse(403, {
    detail: 'Missing CSRF token',
    status: 403,
    title: 'Forbidden',
    type: '/api/problems/forbidden',
  });

  response = await client
    .post('/w', {
      headers: {
        'X-CSRF-Token': 'fuck',
      },
    })
    .catch((e) => e.response);
  expect(response).toMatchResponse(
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
  expect(response).toMatchResponse(201);
});

test('csrf unique', async () => {
  const app = createApp();
  const numAgents = 6;

  const tokens = await Promise.all(
    Array.from({ length: numAgents }).map(() =>
      request
        .agent(app)
        .get('/')
        .then((r) => r.body.token),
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
  expect(response).toMatchResponse(
    200,
    expect.objectContaining({ token: expect.any(String) }),
  );
  const csrfToken = (response.jsonData as any)?.token;

  // expect(await client.cookieJar.getCookies(response.url)).toEqual([]);

  response = await client
    .post('/w', {
      headers: {
        'X-CSRF-Token': csrfToken,
      },
    })
    .catch((e) => e.response);

  expect(response).toMatchResponse(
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
  expect(response).toMatchResponse(201);
});

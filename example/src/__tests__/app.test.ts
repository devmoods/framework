import { createTestClient } from '@devmoods/express-extras/vitest';

import { createServer } from '../api/index.js';

test('GET /docs', async () => {
  const server = await createServer();
  const client = await createTestClient(server);

  const response = await client.get('/api/v1/docs');

  await expect(response).toMatchResponse(200, expect.any(Object));
});

test('GET /analytics.js', async () => {
  const server = await createServer();
  const client = await createTestClient(server);

  const response = await client.get('/analytics.js');

  expect(response.status).toEqual(200);
  await expect(response.text()).resolves.toEqual('// no-op analytics proxy');
});

test.each(['ready', 'live'])('GET /health/%s', async (type) => {
  const server = await createServer();
  const client = await createTestClient(server);

  const response = await client.get(`/health/${type}`);

  await expect(response).toMatchResponse(200, {
    status: 'ok',
    timestamp: expect.any(String),
    type,
  });
});

test('GET /admin', async () => {
  const server = await createServer();
  const client = await createTestClient(server);

  const response = await client.get('/admin');

  await expect(response).toMatchResponse(401);
});

test('GET /csrf', async () => {
  const server = await createServer();
  const client = await createTestClient(server);

  const response = await client.get('/csrf');

  await expect(response).toMatchResponse(200, {
    token: expect.any(String),
  });

  expect(Object.fromEntries(response.headers.entries())).toEqual(
    expect.objectContaining({
      'set-cookie': expect.stringMatching(/x-csrf-token/),
    }),
  );
});

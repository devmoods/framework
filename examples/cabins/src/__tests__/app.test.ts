import { createTestClient } from '@devmoods/express-extras/vitest';

import { app } from '../api/index.js';

test('GET /docs', async () => {
  const client = await createTestClient(app);

  const response = await client.get('/api/v1/docs');

  await expect(response).toMatchResponse(200, expect.any(Object));
});

test('GET /analytics.js', async () => {
  const client = await createTestClient(app);

  const response = await client.get('/analytics.js');

  expect(response.status).toEqual(200);
  await expect(response.text()).resolves.toEqual('// no-op analytics proxy');
});

test.each(['ready', 'live'])('GET /health/%s', async (type) => {
  const client = await createTestClient(app);

  const response = await client.get(`/health/${type}`);

  await expect(response).toMatchResponse(200, {
    status: 'ok',
    timestamp: expect.any(String),
    type,
  });
});

test('GET /superadmin', async () => {
  const client = await createTestClient(app);

  const response = await client.get('/superadmin');

  await expect(response).toMatchResponse(401);
});

test('GET /api/v1/unknown is a JSON 404 and not a page', async () => {
  const client = await createTestClient(app);

  await expect(await client.get('/api/v1/unknown')).toMatchResponse(
    404,
    expect.objectContaining({ title: 'Not Found' }),
  );
});

test('GET /api/v1/membership/plans is empty without Stripe', async () => {
  const client = await createTestClient(app);

  await expect(await client.get('/api/v1/membership/plans')).toMatchResponse(
    200,
    [],
  );
});

test('GET /csrf', async () => {
  const client = await createTestClient(app);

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

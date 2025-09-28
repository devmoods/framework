import { createTestClient } from '@devmoods/express-extras/vitest';

import { createServer } from '../api/index.js';

test('GET /docs', async () => {
  const { app } = await createServer();
  const client = await createTestClient(app);

  const response = await client.get('/api/v1/docs');

  expect(response).toMatchResponse(200, expect.any(Object));
});

test('GET /analytics.js', async () => {
  const { app } = await createServer();
  const client = await createTestClient(app);

  const response = await client.get('/analytics.js');

  expect(response.status).toEqual(200);
  await expect(response.text()).resolves.toEqual('// no-op analytics proxy');
});

test.each(['ready', 'live'])('GET /health/%s', async (type) => {
  const { app } = await createServer();
  const client = await createTestClient(app);

  const response = await client.get(`/health/${type}`);

  expect(response).toMatchResponse(200, {
    status: 'ok',
    timestamp: expect.any(String),
    type,
  });
});

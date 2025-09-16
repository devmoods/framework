import request from 'supertest';

import { createServer } from '../api/index.js';

test('GET /docs', async () => {
  const { app } = await createServer();

  const response = await request(app).get('/api/v1/docs').send();

  expect(response).toMatchResponse(200, expect.any(Object));
});

test('GET /analytics.js', async () => {
  const { app } = await createServer();

  const response = await request(app).get('/analytics.js').send();

  expect(response.status).toEqual(200);
  expect(response.text).toEqual('// no-op analytics proxy');
});

test.each(['ready', 'live'])('GET /health/%s', async (type) => {
  const { app } = await createServer();

  const response = await request(app).get(`/health/${type}`).send();

  expect(response).toMatchResponse(200, {
    status: 'ok',
    timestamp: expect.any(String),
    type,
  });
});

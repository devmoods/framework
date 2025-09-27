import express from 'express';

import { before, route } from '../middleware.js';
import { rateLimit } from '../rate-limit.js';
import { createRedis } from '../redis.js';
import { createTestClient } from '../vitest/index.js';

test('rateLimit()', async () => {
  const redis = createRedis();
  await redis.connect();

  const middleware = rateLimit(redis, { max: 2, getKey: () => 'test' });
  await middleware.clear('test');

  const app = express();
  app.use(before());
  app.use(middleware);
  app.post(
    '/',
    route(() => {
      return 200;
    }),
  );

  const apiClient = await createTestClient(app);

  let response = await apiClient.post('/');
  expect(response).toMatchResponse(200, expect.objectContaining({}));
  expect(response.headers.get('x-ratelimit-limit')).toEqual('2');
  expect(response.headers.get('x-ratelimit-remaining')).toEqual('1');

  response = await apiClient.post('/');
  expect(response).toMatchResponse(200, expect.objectContaining({}));
  expect(response.headers.get('x-ratelimit-limit')).toEqual('2');
  expect(response.headers.get('x-ratelimit-remaining')).toEqual('0');

  response = await apiClient.post('/').catch((e) => e.response);
  expect(response).toMatchResponse(429, expect.objectContaining({}));
  expect(response.headers.get('x-ratelimit-limit')).toEqual('2');

  await middleware.clearAll();

  response = await apiClient.post('/');
  expect(response).toMatchResponse(200, expect.objectContaining({}));
  expect(response.headers.get('x-ratelimit-limit')).toEqual('2');
  expect(response.headers.get('x-ratelimit-remaining')).toEqual('1');

  await redis.close();
});

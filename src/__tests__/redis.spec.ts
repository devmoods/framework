import { test } from 'vitest';

import { createRedis } from '../redis.js';

test('redis', async () => {
  const redis = createRedis();

  await redis.connect();
  await redis.ping();
  await redis.quit();
});

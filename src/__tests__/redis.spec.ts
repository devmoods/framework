import { expect, test, vi } from 'vitest';

import { createRedis } from '../redis.js';

test('redis', async () => {
  const redis = createRedis();

  await redis.connect();
  await redis.ping();
  await redis.quit();
});

test('redis onError()', () => {
  const onError = vi.fn();
  const redis = createRedis({ onError });

  const error = new Error('Hello World');
  redis.emit('error', error);

  expect(onError).toHaveBeenCalledWith(error);
});

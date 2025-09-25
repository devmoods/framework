import { connectRedis, createRedis, pingRedis, stopRedis } from '../redis.js';

test('redis', async () => {
  const redis = createRedis();

  await redis.connect();
  await redis.ping();
  await redis.close();
});

test('redis onError()', () => {
  const onError = vi.fn();
  const redis = createRedis({ onError });

  const error = new Error('Hello World');
  redis.emit('error', error);

  expect(onError).toHaveBeenCalledWith(error);
});

test('connectRedis()', async () => {
  const redis = createRedis();
  await connectRedis(redis);
  await pingRedis(redis);
  await stopRedis(redis);
});

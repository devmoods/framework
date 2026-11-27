import { TimeoutError } from '@devmoods/fetch';

import { connectRedis, createRedis } from '../redis.js';

test('redis', async () => {
  const redis = createRedis();

  await redis.connect();
  await redis.ping();
  await redis.close();
});

test('connectRedis() connects', async () => {
  const redis = createRedis();

  await connectRedis(redis);
  await redis.ping();
  await redis.close();
});

test('connectRedis() gives up and closes the client when Redis is down', async () => {
  const redis = createRedis({ url: 'redis://127.0.0.1:1' });

  await expect(connectRedis(redis, { timeoutMs: 50 })).rejects.toBeInstanceOf(
    TimeoutError,
  );
  expect(redis.isOpen).toBe(false);
});

test('connectRedis() rejects when connect fails', async () => {
  const redis = createRedis();
  await redis.connect();

  await expect(connectRedis(redis)).rejects.toThrow('Socket already opened');
  await redis.close();
});

test('redis onError()', () => {
  const onError = vi.fn();
  const redis = createRedis({ onError });

  const error = new Error('Hello World');
  redis.emit('error', error);

  expect(onError).toHaveBeenCalledWith(error);
});

test('connectRedis() rejects with TimeoutError even if destroy() throws', async () => {
  const client = {
    connect: () => new Promise<void>(() => {}),
    destroy: () => {
      throw new Error('destroy failed');
    },
  };

  await expect(
    connectRedis(client as any, { timeoutMs: 20 }),
  ).rejects.toBeInstanceOf(TimeoutError);
});

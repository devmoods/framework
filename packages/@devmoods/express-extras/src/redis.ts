import { config } from '@devmoods/config';
import { createClient } from 'redis';

import { withTimeout } from './utils.js';

export interface RedisOptions {
  url?: string;
  onError?: (error: Error) => void;
}

export type RedisClient = ReturnType<typeof createClient>;

export function createRedis({
  url = config.REDIS_URL,
  onError,
}: RedisOptions = {}): RedisClient {
  const client = createClient({ url });
  // Always attach a listener even if
  // onError is not provided.
  client.on('error', (error) => {
    onError?.(error);
  });

  return client;
}

export async function connectRedis(
  redis: RedisClient,
  shouldContinue: boolean = true,
): Promise<void> {
  try {
    await withTimeout(redis.connect(), 10000);
  } catch (error) {
    if (shouldContinue) {
      return;
    }
    throw new Error('Failed to connect to Redis', { cause: error });
  }
}

export async function stopRedis(redis: RedisClient, timeout = 10000) {
  try {
    return await withTimeout(redis.close(), timeout);
  } catch {
    return redis.destroy();
  }
}

export function pingRedis(redis: RedisClient, timeout = 1000) {
  return withTimeout(redis.ping(), timeout);
}

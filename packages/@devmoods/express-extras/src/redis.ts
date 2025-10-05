import { config } from '@devmoods/config';
import { createClient } from 'redis';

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

import { createClient } from 'redis';

export interface RedisOptions {
  url?: string;
  onError: (error: Error) => void;
}

export type RedisClient = ReturnType<typeof createClient>;

export function createRedis({
  url = process.env.REDIS_URL!,
  onError,
}: RedisOptions): RedisClient {
  const client = createClient({ url });
  client.on('error', onError);
  return client;
}

import { createNodeRedisClient } from 'handy-redis';

export type RedisClient = ReturnType<typeof createRedis>;

export interface RedisOptions {
  url?: string;
  onError: (error: Error) => void;
}

export function createRedis({
  url = process.env.REDIS_URL!,
  onError,
}: RedisOptions) {
  const client = createNodeRedisClient(url);
  client.nodeRedis.on('error', onError);
  return client;
}

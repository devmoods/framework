import { promisify } from 'util';

import redis from 'redis';

export interface RedisOptions {
  url?: string;
  onError: (error: Error) => void;
}

export function createRedis({
  url = process.env.REDIS_URL!,
  onError,
}: RedisOptions) {
  const client = redis.createClient(url);
  client.on('error', onError);

  return {
    set: promisify(client.set).bind(client),
    get: promisify(client.get).bind(client),
    del: promisify(client.del).bind(client),
    hget: promisify(client.hget).bind(client),
    hgetall: promisify(client.hgetall).bind(client),
    sadd: promisify(client.sadd).bind(client) as (
      key: string,
      ...members: any[]
    ) => Promise<number>,
    smembers: promisify(client.smembers).bind(client),
    sismember: promisify(client.sismember).bind(client),
    client,
    end: promisify(client.quit).bind(client),
    instance: client,
  };
}

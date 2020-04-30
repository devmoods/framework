import redis from 'redis';
import { promisify } from 'util';

type RedisOptions = {
  onError: (error: Error) => void;
};

export function createRedis({ onError }: RedisOptions) {
  const client = redis.createClient(process.env.REDIS_URL!);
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
    end: promisify(client.quit),
    instance: client,
  };
}

import { type RedisClient } from './redis.js';

export interface CacheAdapter {
  get(key: string): Promise<any>;
  set(
    key: string,
    value: any,
    expires?: number | null | undefined,
  ): Promise<void>;
  clear(key?: string): Promise<void>;
}

export function createRedisCacheAdapter(redis: RedisClient): CacheAdapter {
  return {
    async get(key: string) {
      const value = await redis.get(key);
      if (value == null) {
        return null;
      }
      return JSON.parse(value);
    },
    async set(key: string, value: unknown, expires: number) {
      await redis.set(key, JSON.stringify(value), { PX: expires });
    },
    async clear(key?: string) {
      if (key) {
        await redis.del(key);
      }
    },
  };
}

export function createMemoryCacheAdapter(): CacheAdapter {
  const cache = new Map<string, [unknown, number | null]>();
  return {
    async get(key: string) {
      const entry = cache.get(key);
      if (entry == null) {
        return null;
      }
      const [value, expires] = entry;
      if (expires != null && Date.now() >= expires) {
        cache.delete(key);
        return null;
      }

      return value;
    },
    async set(key: string, value: unknown, expires?: number) {
      cache.set(key, [value, expires == null ? null : Date.now() + expires]);
    },
    async clear(key?: string) {
      if (key) {
        cache.delete(key);
      } else {
        cache.clear();
      }
    },
  };
}

export function createCache(adapter: CacheAdapter) {
  async function cached<T>(
    key: string,
    expiresMs: number | null | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    const cachedValue = await adapter.get(key);

    if (cachedValue != null) {
      return cachedValue;
    }

    const result = await fn();
    await adapter.set(key, result, expiresMs);

    return result;
  }

  return {
    set: adapter.set.bind(adapter),
    get: adapter.get.bind(adapter),
    clear: adapter.clear.bind(adapter),
    wrap: cached,
  };
}

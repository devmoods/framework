import { config } from '@devmoods/config';

import { type RedisClient } from './redis.js';

const MAX_CACHE_KEY_SIZE_BYTES = 256;

export interface CacheOptions {
  key?: string;
  expiresMs?: number | null;
}

export interface CacheAdapter {
  get(key: string): Promise<any>;
  set(
    key: string,
    value: any,
    expires?: number | null | undefined,
  ): Promise<void>;
  clear(key?: string): Promise<void>;
}

export interface RedisCacheAdapterOptions {
  keyPrefix?: string;
}

export interface MemoryCacheAdapterOptions {
  maxSize?: number;
}

export function createRedisCacheAdapter(
  redis: RedisClient,
  options: RedisCacheAdapterOptions = {},
): CacheAdapter {
  const { keyPrefix = `${config.REDIS_KEY_PREFIX}cache:` } = options;
  const withKeyPrefix = (key: string) => `${keyPrefix}${key}`;

  return {
    async get(key: string) {
      const value = await redis.get(withKeyPrefix(key));
      if (value == null) {
        return null;
      }
      return JSON.parse(value);
    },
    async set(key: string, value: unknown, expires?: number | null) {
      const serializedValue = JSON.stringify(value);

      if (expires == null) {
        await redis.set(withKeyPrefix(key), serializedValue);
        return;
      }

      await redis.set(withKeyPrefix(key), serializedValue, {
        PX: expires,
      });
    },
    async clear(key?: string) {
      if (key) {
        await redis.del(withKeyPrefix(key));
        return;
      }

      let cursor = '0';
      const pattern = `${keyPrefix}*`;

      do {
        const result = await redis.scan(cursor, {
          MATCH: pattern,
          COUNT: 100,
        });

        cursor = result.cursor;

        /* v8 ignore next -- @preserve */
        if (result.keys.length > 0) {
          await redis.unlink(result.keys);
        }
      } while (cursor !== '0');
    },
  };
}

export function createMemoryCacheAdapter(
  options: MemoryCacheAdapterOptions = {},
): CacheAdapter {
  const { maxSize } = options;
  const cache = new Map<string, [unknown, number | null]>();

  const evictLeastRecentlyUsedEntries = () => {
    if (maxSize == null) {
      return;
    }

    while (cache.size > maxSize) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey == null) {
        return;
      }

      cache.delete(oldestKey);
    }
  };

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

      // Mark as recently used by deleting the entry and adding it back to the cache
      cache.delete(key);
      cache.set(key, entry);
      return value;
    },
    async set(key: string, value: unknown, expires?: number) {
      cache.delete(key);
      cache.set(key, [value, expires == null ? null : Date.now() + expires]);
      evictLeastRecentlyUsedEntries();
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

export type Cache = ReturnType<typeof createCache>;

export function createCache(adapter: CacheAdapter) {
  async function cached<T>(
    key: string,
    options: CacheOptions | number | null,
    fn: () => Promise<T>,
  ): Promise<T> {
    assertCacheKeySize(key);

    const cachedValue = await adapter.get(key);

    if (cachedValue != null) {
      return cachedValue;
    }

    const expiresMs =
      typeof options === 'number' || options == null
        ? options
        : options.expiresMs;
    const result = await fn();
    await adapter.set(key, result, expiresMs);

    return result;
  }

  function cachedFn<T, Arguments extends any[]>(
    options: CacheOptions | number | null,
    fn: (...args: Arguments) => T | Promise<T>,
  ) {
    const getCacheKey = (...args: Arguments) => {
      const baseKey =
        typeof options === 'object' && options != null
          ? options.key
          : undefined;
      const cacheKey = `${baseKey ?? Buffer.from(fn.toString()).toString('hex')}-${hashKey(args)}`;
      assertCacheKeySize(cacheKey);
      return cacheKey;
    };

    const wrapped = async (...args: Arguments): Promise<T> => {
      const cacheKey = getCacheKey(...args);
      const cachedValue = await adapter.get(cacheKey);

      if (cachedValue != null) {
        return cachedValue;
      }

      const expiresMs =
        typeof options === 'number' || options == null
          ? options
          : options.expiresMs;

      const result = await fn(...args);
      await adapter.set(cacheKey, result, expiresMs);

      return result;
    };

    wrapped.clear = (...args: Arguments) => adapter.clear(getCacheKey(...args));

    return wrapped;
  }

  return {
    set: adapter.set.bind(adapter),
    get: adapter.get.bind(adapter),
    clear: adapter.clear.bind(adapter),
    wrap: cached,
    decorate: cachedFn,
    hashKey,
  };
}

function hashKey(obj: unknown): string {
  return JSON.stringify(obj, (_, value) => {
    if (!isPlainObject(value)) {
      return value;
    }

    return Object.keys(value)
      .sort()
      .reduce<Record<string, unknown>>((result, key) => {
        result[key] = value[key];
        return result;
      }, {});
  });
}

function assertCacheKeySize(key: string) {
  if (Buffer.byteLength(key, 'utf8') <= MAX_CACHE_KEY_SIZE_BYTES) {
    return;
  }

  throw new Error(
    `Cache key exceeds ${MAX_CACHE_KEY_SIZE_BYTES} bytes. Provide a shorter explicit key or reduce the size of the cache arguments.`,
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (Object.prototype.toString.call(value) !== '[object Object]') {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

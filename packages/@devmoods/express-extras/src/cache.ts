import { randomUUID } from 'node:crypto';

import { config } from '@devmoods/config';

import { type RedisClient } from './redis.js';

const MAX_CACHE_KEY_SIZE_BYTES = 256;

type CacheValue = {} | null;

interface CacheEntry {
  value: any;
}

export interface CacheOptions {
  key?: string;
  expiresMs?: number | null;
}

export abstract class CacheAdapter {
  abstract get(key: string): Promise<any>;
  getEntry?(key: string): Promise<CacheEntry | null>;
  abstract set(
    key: string,
    value: CacheValue,
    expires?: number | null | undefined,
  ): Promise<void>;
  abstract clear(key?: string): Promise<void>;
}

export interface RedisCacheAdapterOptions {
  keyPrefix?: string;
}

export interface MemoryCacheAdapterOptions {
  maxSize?: number;
}

export class RedisCacheAdapter extends CacheAdapter {
  redis: RedisClient;
  keyPrefix: string;

  constructor(
    redis: RedisClient,
    {
      keyPrefix = `${config.REDIS_KEY_PREFIX}cache:`,
    }: RedisCacheAdapterOptions = {},
  ) {
    super();
    this.redis = redis;
    this.keyPrefix = keyPrefix;
  }

  async get(key: string) {
    const entry = await this.getEntry(key);
    return entry == null ? null : entry.value;
  }

  async getEntry(key: string): Promise<CacheEntry | null> {
    const value = await this.redis.get(this.withKeyPrefix(key));
    if (value == null) {
      return null;
    }
    return { value: JSON.parse(value) };
  }

  async set(key: string, value: CacheValue, expires?: number | null) {
    const serializedValue = JSON.stringify(value);

    if (expires == null) {
      await this.redis.set(this.withKeyPrefix(key), serializedValue);
      return;
    }

    await this.redis.set(this.withKeyPrefix(key), serializedValue, {
      PX: expires,
    });
  }

  async clear(key?: string) {
    if (key) {
      await this.redis.del(this.withKeyPrefix(key));
      return;
    }

    let cursor = '0';
    const pattern = `${this.keyPrefix}*`;

    do {
      const result = await this.redis.scan(cursor, {
        MATCH: pattern,
        COUNT: 100,
      });

      cursor = result.cursor;

      /* v8 ignore next -- @preserve */
      if (result.keys.length > 0) {
        await this.redis.unlink(result.keys);
      }
    } while (cursor !== '0');
  }

  private withKeyPrefix(key: string) {
    return `${this.keyPrefix}${key}`;
  }
}

export function createRedisCacheAdapter(
  redis: RedisClient,
  options: RedisCacheAdapterOptions = {},
): CacheAdapter {
  return new RedisCacheAdapter(redis, options);
}

export class MemoryCacheAdapter extends CacheAdapter {
  maxSize?: number;
  #cache = new Map<string, [unknown, number | null]>();

  constructor({ maxSize }: MemoryCacheAdapterOptions = {}) {
    super();
    this.maxSize = maxSize;
  }

  async get(key: string) {
    const entry = await this.getEntry(key);
    return entry == null ? null : entry.value;
  }

  async getEntry(key: string): Promise<CacheEntry | null> {
    const entry = this.#cache.get(key);
    if (entry == null) {
      return null;
    }
    const [value, expires] = entry;
    if (expires != null && Date.now() >= expires) {
      this.#cache.delete(key);
      return null;
    }

    // Mark as recently used by deleting the entry and adding it back to the cache
    this.#cache.delete(key);
    this.#cache.set(key, entry);
    return { value };
  }

  async set(key: string, value: CacheValue, expires?: number) {
    this.#cache.delete(key);
    this.#cache.set(key, [
      value,
      expires == null ? null : Date.now() + expires,
    ]);
    this.evictLeastRecentlyUsedEntries();
  }

  async clear(key?: string) {
    if (key) {
      this.#cache.delete(key);
    } else {
      this.#cache.clear();
    }
  }

  private evictLeastRecentlyUsedEntries() {
    if (this.maxSize == null) {
      return;
    }

    while (this.#cache.size > this.maxSize) {
      const oldestKey = this.#cache.keys().next().value;
      if (oldestKey == null) {
        return;
      }

      this.#cache.delete(oldestKey);
    }
  }
}

export function createMemoryCacheAdapter(
  options: MemoryCacheAdapterOptions = {},
): CacheAdapter {
  return new MemoryCacheAdapter(options);
}

export type Cache = ReturnType<typeof createCache>;

export function createCache(adapter: CacheAdapter) {
  async function getEntry(key: string): Promise<CacheEntry | null> {
    if (adapter.getEntry != null) {
      return adapter.getEntry(key);
    }

    const value = await adapter.get(key);
    return value == null ? null : { value };
  }

  async function cached<T extends CacheValue>(
    key: string,
    options: CacheOptions | number | null,
    fn: () => Promise<T>,
  ): Promise<T> {
    assertCacheKeySize(key);

    const entry = await getEntry(key);

    if (entry != null) {
      return entry.value;
    }

    const expiresMs =
      typeof options === 'number' || options == null
        ? options
        : options.expiresMs;
    const result = await fn();
    await adapter.set(key, result, expiresMs);

    return result;
  }

  function cachedFn<T extends CacheValue, Arguments extends any[]>(
    options: CacheOptions | number | null,
    fn: (...args: Arguments) => T | Promise<T>,
  ) {
    const explicitKey =
      typeof options === 'object' && options != null ? options.key : undefined;
    const baseKey = explicitKey ?? randomUUID();

    const getCacheKey = (...args: Arguments) => {
      const cacheKey = `${baseKey}-${hashKey(args)}`;
      assertCacheKeySize(cacheKey);
      return cacheKey;
    };

    const wrapped = async (...args: Arguments): Promise<T> => {
      const cacheKey = getCacheKey(...args);
      const entry = await getEntry(cacheKey);

      if (entry != null) {
        return entry.value;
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

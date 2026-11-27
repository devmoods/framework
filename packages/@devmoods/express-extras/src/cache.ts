import { randomUUID } from 'node:crypto';

import { config } from '@devmoods/config';

import { type RedisClient } from './redis.js';

const MAX_CACHE_KEY_SIZE_BYTES = 256;

// JSON.stringify never returns an empty string, so it can mark a stored undefined.
const REDIS_UNDEFINED_VALUE = '';

export interface CacheOptions {
  key?: string;
  expiresMs?: number | null;
}

export interface CacheEntry {
  value: any;
}

export abstract class CacheAdapter {
  /** Returns null on a miss, so a stored null or undefined is still a hit. */
  abstract lookup(key: string): Promise<CacheEntry | null>;
  async get(key: string): Promise<any> {
    const entry = await this.lookup(key);
    return entry == null ? null : entry.value;
  }
  abstract set(
    key: string,
    value: any,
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
    if (!keyPrefix) {
      // An empty prefix would make clear() scan `*` and wipe the whole database.
      throw new Error('RedisCacheAdapter requires a nonempty keyPrefix');
    }
    this.redis = redis;
    this.keyPrefix = keyPrefix;
  }

  async lookup(key: string) {
    const value = await this.redis.get(this.withKeyPrefix(key));
    if (value == null) {
      return null;
    }
    if (value === REDIS_UNDEFINED_VALUE) {
      return { value: undefined };
    }
    return { value: JSON.parse(value) };
  }

  async set(key: string, value: unknown, expires?: number | null) {
    if (expires != null) {
      if (!Number.isFinite(expires)) {
        throw new RangeError('Cache expiration must be a finite number');
      }
      if (expires <= 0) {
        await this.clear(key);
        return;
      }
    }

    // JSON.stringify returns undefined for undefined, functions and symbols.
    const serializedValue = JSON.stringify(value) ?? REDIS_UNDEFINED_VALUE;

    if (expires == null) {
      await this.redis.set(this.withKeyPrefix(key), serializedValue);
      return;
    }

    await this.redis.set(this.withKeyPrefix(key), serializedValue, {
      expiration: { type: 'PX', value: Math.ceil(expires) },
    });
  }

  async clear(key?: string) {
    if (key !== undefined) {
      await this.redis.del(this.withKeyPrefix(key));
      return;
    }

    let cursor = '0';
    // Escape Redis glob metacharacters so the prefix is matched literally.
    const pattern = `${this.keyPrefix.replace(/[\\*?[\]]/g, '\\$&')}*`;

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

  async lookup(key: string) {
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

  async set(key: string, value: unknown, expires?: number | null) {
    if (expires != null) {
      if (!Number.isFinite(expires)) {
        throw new RangeError('Cache expiration must be a finite number');
      }
      if (expires <= 0) {
        this.#cache.delete(key);
        return;
      }
    }

    this.#cache.delete(key);
    this.#cache.set(key, [
      value,
      expires == null ? null : Date.now() + expires,
    ]);
    this.evictLeastRecentlyUsedEntries();
  }

  async clear(key?: string) {
    if (key !== undefined) {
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
  async function cached<T>(
    key: string,
    options: CacheOptions | number | null,
    fn: () => Promise<T>,
  ): Promise<T> {
    assertCacheKeySize(key);

    const entry = await adapter.lookup(key);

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

  function cachedFn<T, Arguments extends any[]>(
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
      const entry = await adapter.lookup(cacheKey);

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
    lookup: adapter.lookup.bind(adapter),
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
      }, Object.create(null));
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

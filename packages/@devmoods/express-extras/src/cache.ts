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
        // SCAN reads all keys in the database, not only ours. Each round trip
        // reads about COUNT of them.
        COUNT: 1000,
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

interface MemoryEntry {
  key: string;
  value: unknown;
  expires: number | null;
  older: MemoryEntry | undefined;
  newer: MemoryEntry | undefined;
}

export class MemoryCacheAdapter extends CacheAdapter {
  maxSize?: number;
  #cache = new Map<string, MemoryEntry>();
  // A fresh Map iterator can scan past many deleted keys on each eviction.
  // Keep the entries linked in order of use, even if maxSize is set later.
  #oldest?: MemoryEntry;
  #newest?: MemoryEntry;

  constructor({ maxSize }: MemoryCacheAdapterOptions = {}) {
    super();
    this.maxSize = maxSize;
  }

  async lookup(key: string) {
    const entry = this.#cache.get(key);
    if (entry == null) {
      return null;
    }
    const { value, expires } = entry;
    if (expires != null && Date.now() >= expires) {
      this.#remove(entry);
      return null;
    }

    if (entry !== this.#newest) {
      this.#unlink(entry);
      this.#append(entry);
    }

    return { value };
  }

  async set(key: string, value: unknown, expires?: number | null) {
    if (expires != null) {
      if (!Number.isFinite(expires)) {
        throw new RangeError('Cache expiration must be a finite number');
      }
      if (expires <= 0) {
        this.#remove(this.#cache.get(key));
        return;
      }
    }

    let expiresAt: number | null = null;
    if (expires != null || this.#oldest?.expires != null) {
      const now = Date.now();
      expiresAt = expires == null ? null : now + expires;
      this.#removeExpired(now);
    }

    let entry = this.#cache.get(key);
    if (entry) {
      this.#unlink(entry);
      entry.value = value;
      entry.expires = expiresAt;
    } else {
      entry = {
        key,
        value,
        expires: expiresAt,
        older: undefined,
        newer: undefined,
      };
      this.#cache.set(key, entry);
    }

    this.#append(entry);

    while (
      this.maxSize != null &&
      this.#cache.size > this.maxSize &&
      this.#oldest
    ) {
      this.#remove(this.#oldest);
    }
  }

  async clear(key?: string) {
    if (key !== undefined) {
      this.#remove(this.#cache.get(key));
    } else {
      this.#cache.clear();
      this.#oldest = undefined;
      this.#newest = undefined;
    }
  }

  #removeExpired(now: number) {
    // Two removals per write can catch up after a burst of expirations.
    // Stop at the first live entry to keep the same LRU evictions.
    for (let i = 0; i < 2; i++) {
      const oldest = this.#oldest;
      if (oldest?.expires == null || oldest.expires > now) {
        break;
      }
      this.#remove(oldest);
    }
  }

  #remove(entry: MemoryEntry | undefined) {
    if (entry) {
      this.#unlink(entry);
      this.#cache.delete(entry.key);
    }
  }

  #unlink({ older, newer }: MemoryEntry) {
    if (older) {
      older.newer = newer;
    } else {
      this.#oldest = newer;
    }

    if (newer) {
      newer.older = older;
    } else {
      this.#newest = older;
    }
  }

  #append(entry: MemoryEntry) {
    entry.older = this.#newest;
    entry.newer = undefined;
    if (this.#newest) {
      this.#newest.newer = entry;
    } else {
      this.#oldest = entry;
    }
    this.#newest = entry;
  }
}

export function createMemoryCacheAdapter(
  options: MemoryCacheAdapterOptions = {},
): CacheAdapter {
  return new MemoryCacheAdapter(options);
}

export type Cache = ReturnType<typeof createCache>;

export function createCache(adapter: CacheAdapter) {
  // Misses on the same key share one call to fn while it runs (singleflight),
  // so an entry that expires under load is computed once per process.
  const inFlight = new Map<string, Promise<unknown>>();

  function loadOnce<T>(
    key: string,
    options: CacheOptions | number | null,
    fn: () => T | Promise<T>,
  ): Promise<T> {
    const pending = inFlight.get(key);
    if (pending !== undefined) {
      return pending as Promise<T>;
    }

    // clear() or set() may drop this flight; then its result is stale and
    // must not be stored.
    const isCurrent = () => inFlight.get(key) === promise;
    const promise = load(key, options, fn, isCurrent).finally(() => {
      if (isCurrent()) {
        inFlight.delete(key);
      }
    });

    inFlight.set(key, promise);
    return promise;
  }

  async function load<T>(
    key: string,
    options: CacheOptions | number | null,
    fn: () => T | Promise<T>,
    isCurrent: () => boolean,
  ): Promise<T> {
    const entry = await adapter.lookup(key);
    if (entry != null) {
      return entry.value;
    }

    const result = await fn();
    if (isCurrent()) {
      await adapter.set(key, result, getExpiresMs(options));
    }
    return result;
  }

  async function cached<T>(
    key: string,
    options: CacheOptions | number | null,
    fn: () => Promise<T>,
  ): Promise<T> {
    assertCacheKeySize(key);
    return loadOnce(key, options, fn);
  }

  function cachedFn<T, Arguments extends any[]>(
    options: CacheOptions | number | null,
    fn: (...args: Arguments) => T | Promise<T>,
  ) {
    const explicitKey =
      typeof options === 'object' && options != null ? options.key : undefined;
    const baseKey = explicitKey ?? randomUUID();

    const getCacheKey = (...args: Arguments) => {
      // These arguments have no keys to sort. An inherited toJSON on
      // the array could still return an object.
      const hash =
        !('toJSON' in args) && args.every(isSimpleArgument)
          ? JSON.stringify(args)
          : hashKey(args);
      const cacheKey = `${baseKey}-${hash}`;
      assertCacheKeySize(cacheKey);
      return cacheKey;
    };

    const wrapped = async (...args: Arguments): Promise<T> =>
      loadOnce(getCacheKey(...args), options, () => fn(...args));

    wrapped.clear = (...args: Arguments) => clear(getCacheKey(...args));

    return wrapped;
  }

  // Calls after a write must not join a flight that started before it.
  function set(key: string, value: any, expires?: number | null | undefined) {
    inFlight.delete(key);
    return adapter.set(key, value, expires);
  }

  function clear(key?: string) {
    if (key === undefined) {
      inFlight.clear();
    } else {
      inFlight.delete(key);
    }
    return adapter.clear(key);
  }

  return {
    set,
    get: adapter.get.bind(adapter),
    lookup: adapter.lookup.bind(adapter),
    clear,
    wrap: cached,
    decorate: cachedFn,
    hashKey,
  };
}

function getExpiresMs(options: CacheOptions | number | null) {
  return typeof options === 'number' || options == null
    ? options
    : options.expiresMs;
}

function isSimpleArgument(value: unknown): boolean {
  return (
    value == null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  );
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

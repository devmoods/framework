import { delay } from '@devmoods/fetch';

import {
  createCache,
  createMemoryCacheAdapter,
  createRedisCacheAdapter,
} from '../cache.js';
import { createRedis } from '../redis.js';

test('cache memory', async () => {
  const cache = createCache(createMemoryCacheAdapter());

  await cache.set('foo', 1, 100);
  expect(await cache.get('foo')).toEqual(1);

  await cache.clear('foo');
  expect(await cache.get('foo')).toEqual(null);

  await cache.set('foo', 1, 100);
  expect(await cache.get('foo')).toEqual(1);
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(await cache.get('foo')).toEqual(null);

  await cache.set('foo', 1);
  await cache.clear();
  expect(await cache.get('foo')).toEqual(null);
});

test('cache redis', async () => {
  const redis = createRedis();
  await redis.connect();

  const cache = createCache(createRedisCacheAdapter(redis));

  await cache.set('foo', 1);
  expect(await cache.get('foo')).toEqual(1);

  await cache.clear('foo');
  expect(await cache.get('foo')).toEqual(null);

  await cache.set('foo', 1, 100);
  expect(await cache.get('foo')).toEqual(1);
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(await cache.get('foo')).toEqual(null);

  await cache.set('a', 1);
  await cache.set('b', 2);
  await cache.clear('a');
  expect(await cache.get('a')).toEqual(null);
  expect(await cache.get('b')).toEqual(2);

  await cache.clear();
  expect(await cache.get('b')).toEqual(null);

  await redis.close();
});

test('cache.wrap', async () => {
  const fn = vi.fn();
  const cache = createCache(createMemoryCacheAdapter());

  function read() {
    return cache.wrap('foo', null, async () => {
      fn();
      return {};
    });
  }

  await read();
  await read();

  await cache.clear();
  expect(fn).toHaveBeenCalledTimes(1);
});

test('cache memory caches a null result', async () => {
  const cache = createCache(createMemoryCacheAdapter());
  const wrappedFn = vi.fn(async () => null);
  const decoratedFn = cache.decorate({ key: 'decorated' }, wrappedFn);

  expect(await cache.wrap('wrapped', null, wrappedFn)).toBe(null);
  expect(await cache.wrap('wrapped', null, wrappedFn)).toBe(null);
  expect(await decoratedFn()).toBe(null);
  expect(await decoratedFn()).toBe(null);

  expect(wrappedFn).toHaveBeenCalledTimes(2);
});

test('cache redis caches a null result', async () => {
  const redis = createRedis();
  await redis.connect();

  const cache = createCache(createRedisCacheAdapter(redis));
  const wrappedFn = vi.fn(async () => null);
  const decoratedFn = cache.decorate({ key: 'decorated-null' }, wrappedFn);

  try {
    await cache.clear();
    expect(await cache.wrap('wrapped-null', null, wrappedFn)).toBe(null);
    expect(await cache.wrap('wrapped-null', null, wrappedFn)).toBe(null);
    expect(await decoratedFn()).toBe(null);
    expect(await decoratedFn()).toBe(null);

    expect(wrappedFn).toHaveBeenCalledTimes(2);
  } finally {
    await cache.clear();
    await redis.close();
  }
});

test('cache remains compatible with adapters without atomic entry reads', async () => {
  const adapter = {
    get: vi.fn().mockResolvedValueOnce(null).mockResolvedValue('cached'),
    set: vi.fn(async () => undefined),
    clear: vi.fn(async () => undefined),
  };
  const cache = createCache(adapter);
  const fn = vi.fn(async () => 'value');

  expect(await cache.wrap('key', null, fn)).toBe('value');
  expect(await cache.wrap('key', null, fn)).toBe('cached');

  expect(adapter.get).toHaveBeenCalledTimes(2);
  expect(adapter.set).toHaveBeenCalledWith('key', 'value', null);
  expect(fn).toHaveBeenCalledOnce();
});

test('cache types exclude undefined results', () => {
  const cache = createCache(createMemoryCacheAdapter());

  // @ts-expect-error undefined is not a cacheable value
  cache.decorate({}, () => undefined);
});

test('cache memory evicts least recently used entries when maxSize is exceeded', async () => {
  const cache = createCache(createMemoryCacheAdapter({ maxSize: 2 }));

  await cache.set('a', 1);
  await cache.set('b', 2);
  expect(await cache.get('a')).toEqual(1);

  await cache.set('c', 3);

  expect(await cache.get('a')).toEqual(1);
  expect(await cache.get('b')).toEqual(null);
  expect(await cache.get('c')).toEqual(3);
});

test('cache memory updates recency when overwriting an existing key', async () => {
  const cache = createCache(createMemoryCacheAdapter({ maxSize: 2 }));

  await cache.set('a', 1);
  await cache.set('b', 2);
  await cache.set('a', 3);
  await cache.set('c', 4);

  expect(await cache.get('a')).toEqual(3);
  expect(await cache.get('b')).toEqual(null);
  expect(await cache.get('c')).toEqual(4);
});

test('cache memory handles negative maxSize without crashing', async () => {
  const cache = createCache(createMemoryCacheAdapter({ maxSize: -1 }));

  await cache.set('a', 1);

  expect(await cache.get('a')).toEqual(null);
});

test('cache.wrap(expiresMs)', async () => {
  const fn = vi.fn();
  const cache = createCache(createMemoryCacheAdapter());

  function read() {
    return cache.wrap('foo', { expiresMs: 1 }, async () => {
      fn();
      return {};
    });
  }

  await read();
  await delay(100);
  await read();

  await cache.clear();
  expect(fn).toHaveBeenCalledTimes(2);
});

test('cache.decorate', async () => {
  const cache = createCache(createMemoryCacheAdapter());
  let i = 1;
  const bar = cache.decorate({}, (value: string) => {
    return value.split('').reverse().join('') + i;
  });

  let value = await bar('foo');
  assertType<string>(value);
  expect(value).toEqual('oof1');

  i += 1;
  value = await bar('foo');
  assertType<string>(value);
  expect(value).toEqual('oof1');
});

test('cache.decorate isolates closures created from the same expression', async () => {
  const cache = createCache(createMemoryCacheAdapter());
  const make = (suffix: string) =>
    cache.decorate({}, (value: string) => `${value}-${suffix}`);
  const withA = make('A');
  const withB = make('B');

  expect(await withA('value')).toBe('value-A');
  expect(await withB('value')).toBe('value-B');
  expect(await withA('value')).toBe('value-A');
  expect(await withB('value')).toBe('value-B');
});

test('cache.decorate shares entries when given the same explicit key', async () => {
  const cache = createCache(createMemoryCacheAdapter());
  const withA = cache.decorate({ key: 'shared' }, () => 'A');
  const withB = cache.decorate({ key: 'shared' }, () => 'B');

  expect(await withA()).toBe('A');
  expect(await withB()).toBe('A');
});

test.each([
  [null, 1],
  [{ expiresMs: 10 }, 2],
  [200, 1],
] as const)('cache.decorate(%s, fn)', async (options, expected) => {
  const fn = vi.fn();
  const cache = createCache(createMemoryCacheAdapter());
  const bar = cache.decorate(options, async (value: string) => {
    fn(value);
    return value;
  });

  await bar('foo');
  await bar('foo');
  await delay(100);
  await bar('foo');

  expect(fn).toHaveBeenCalledTimes(expected);
});

test('cache.decorate().clear', async () => {
  const cache = createCache(createMemoryCacheAdapter());
  const fn = vi.fn();
  const bar = cache.decorate({}, async (value: string) => {
    fn();
    return value;
  });

  await bar('foo');
  await bar.clear('foo');
  await bar('foo');

  expect(fn).toHaveBeenCalledTimes(2);
});

test('cache.wrap throws when key exceeds 256 bytes', async () => {
  const cache = createCache(createMemoryCacheAdapter());
  const key = 'x'.repeat(257);

  await expect(cache.wrap(key, null, async () => 1)).rejects.toThrow(
    'Cache key exceeds 256 bytes',
  );
});

test('cache.decorate throws when generated key exceeds 256 bytes', async () => {
  const cache = createCache(createMemoryCacheAdapter());
  const bar = cache.decorate({ key: 'x'.repeat(250) }, async () => 1);

  await expect(bar('foo')).rejects.toThrow('Cache key exceeds 256 bytes');
});

test('cache.hashKey()', () => {
  const cache = createCache(createMemoryCacheAdapter());
  expect(cache.hashKey({ b: 2, a: 1 })).toEqual('{"a":1,"b":2}');
  expect(cache.hashKey({ a: '', b: null, c: 3 })).toEqual(
    '{"a":"","b":null,"c":3}',
  );
});

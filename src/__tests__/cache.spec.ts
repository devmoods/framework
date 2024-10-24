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

  cache.set('a', 1);
  await cache.clear();
  expect(await cache.get('a')).toEqual(null);

  await redis.quit();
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

test('cache.decorate', async () => {
  const cache = createCache(createMemoryCacheAdapter());
  let i = 1;
  const bar = cache.decorate('baz', { expiresMs: 1000 }, (value: string) => {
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

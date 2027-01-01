import { randomUUID } from 'node:crypto';

import {
  createCache,
  createMemoryCacheAdapter,
  createRedisCacheAdapter,
  MemoryCacheAdapter,
} from '../cache.js';
import { createRedis } from '../redis.js';

test('cache memory', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(0);
  const cache = createCache(createMemoryCacheAdapter());

  await cache.set('foo', 1, 100);

  expect(await cache.get('foo')).toEqual(1);

  await cache.clear('foo');

  expect(await cache.get('foo')).toEqual(null);

  await cache.set('foo', 1, 100);

  expect(await cache.get('foo')).toEqual(1);

  now.mockReturnValue(100);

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

  // Redis expires the key on its own clock, so leave room for a slow test run.
  await cache.set('foo', 1, 1000);

  expect(await cache.get('foo')).toEqual(1);

  await vi.waitFor(async () => expect(await cache.get('foo')).toEqual(null), {
    timeout: 3000,
    interval: 100,
  });

  await cache.set('a', 1);
  await cache.set('b', 2);
  await cache.clear('a');

  expect(await cache.get('a')).toEqual(null);
  expect(await cache.get('b')).toEqual(2);

  await cache.clear();

  expect(await cache.get('b')).toEqual(null);

  await redis.close();
});

test('cache redis rejects an empty keyPrefix before any SCAN/UNLINK', () => {
  const redis = { scan: vi.fn(), unlink: vi.fn(), del: vi.fn() };

  expect(() =>
    createRedisCacheAdapter(redis as any, { keyPrefix: '' }),
  ).toThrow('RedisCacheAdapter requires a nonempty keyPrefix');
  expect(redis.scan).not.toHaveBeenCalled();
  expect(redis.unlink).not.toHaveBeenCalled();
  expect(redis.del).not.toHaveBeenCalled();
});

test('cache redis clear() scans every page, 1000 keys at a time', async () => {
  const scan = vi
    .fn()
    .mockResolvedValueOnce({ cursor: '7', keys: [] })
    .mockResolvedValueOnce({ cursor: '3', keys: ['app:a', 'app:b'] })
    .mockResolvedValueOnce({ cursor: '0', keys: ['app:c'] });
  const unlink = vi.fn().mockResolvedValue(1);
  const cache = createCache(
    createRedisCacheAdapter({ scan, unlink } as any, { keyPrefix: 'app:' }),
  );

  await cache.clear();

  expect(scan.mock.calls).toEqual(
    ['0', '7', '3'].map((cursor) => [cursor, { MATCH: 'app:*', COUNT: 1000 }]),
  );
  expect(unlink.mock.calls).toEqual([[['app:a', 'app:b']], [['app:c']]]);
});

test('cache redis clear() only removes keys under its literal prefix', async () => {
  const redis = createRedis();
  await redis.connect();

  const id = randomUUID();
  const otherKey = `test-cache-other:${id}`;
  // `*` in the prefix must be matched literally, not as a glob.
  const siblingKey = `test-cache-${id}-ab:x`;
  const cache = createCache(
    createRedisCacheAdapter(redis, { keyPrefix: `test-cache-${id}-a*:` }),
  );

  try {
    await redis.set(otherKey, 'x');
    await redis.set(siblingKey, 'y');
    await cache.set('foo', 1);

    await cache.clear();

    expect(await cache.get('foo')).toEqual(null);
    expect(await redis.get(otherKey)).toEqual('x');
    expect(await redis.get(siblingKey)).toEqual('y');
  } finally {
    await redis.del([otherKey, siblingKey]);
    await redis.close();
  }
});

test('cache memory clear("") only removes the empty key', async () => {
  const cache = createCache(createMemoryCacheAdapter());

  await cache.set('', 0);
  await cache.set('user:1', 'alice');
  await cache.clear('');

  expect(await cache.get('')).toEqual(null);
  expect(await cache.get('user:1')).toEqual('alice');
});

test('cache redis clear("") only removes the empty key', async () => {
  const redis = createRedis();
  await redis.connect();

  const cache = createCache(
    createRedisCacheAdapter(redis, {
      keyPrefix: `test-cache-${randomUUID()}:`,
    }),
  );

  try {
    await cache.set('', 0);
    await cache.set('user:1', 'alice');
    await cache.clear('');

    expect(await cache.get('')).toEqual(null);
    expect(await cache.get('user:1')).toEqual('alice');
  } finally {
    await cache.clear();
    await redis.close();
  }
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

test('cache memory keeps the eviction order across expiry and removal', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(0);
  const cache = createCache(createMemoryCacheAdapter({ maxSize: 3 }));

  await cache.set('a', 1);
  await cache.set('b', 2, 10);
  await cache.set('c', 3);
  now.mockReturnValue(10);

  expect(await cache.get('b')).toBeNull();

  await cache.set('d', 4);

  expect(await cache.get('a')).toBe(1);

  await cache.clear('c');
  await cache.set('a', 5, 0);
  await cache.set('e', 6);
  await cache.set('f', 7);

  expect(await cache.get('d')).toBe(4);

  await cache.set('g', 8);

  expect(await cache.get('e')).toBeNull();
});

test('cache memory keeps a replacement when the old value expires', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(0);
  const cache = new MemoryCacheAdapter();
  await cache.set('a', 1, 10);
  await cache.set('b', 2, 10);

  now.mockReturnValue(10);
  await cache.set('b', 3, 20);
  await cache.set('c', 4);

  expect(await cache.get('b')).toBe(3);

  now.mockReturnValue(30);

  expect(await cache.get('b')).toBeNull();
  expect(await cache.get('c')).toBe(4);
});

test('cache memory removes two expired keys per write until it reaches a live one', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(0);
  const cache = new MemoryCacheAdapter();
  await cache.set('a', 1, 10);
  await cache.set('b', 2, 10);
  await cache.set('c', 3, 10);
  await cache.set('live', 4, 20);

  now.mockReturnValue(10);
  // Reading an expired key would remove it too.
  const remove = vi.spyOn(Map.prototype, 'delete');

  try {
    await cache.set('d', 5, 10);

    expect(remove.mock.calls).toEqual([['a'], ['b']]);

    remove.mockClear();
    await cache.set('e', 6);

    expect(remove.mock.calls).toEqual([['c']]);
  } finally {
    remove.mockRestore();
  }
});

test('cache memory keeps the most recent keys when the limit drops', async () => {
  const cache = new MemoryCacheAdapter();

  await cache.set('a', 1);
  await cache.set('', 2);
  await cache.set('b', 3);
  await cache.set('c', 4);
  await cache.get('');

  cache.maxSize = 2;
  await cache.set('d', 5);

  expect(await cache.get('a')).toBeNull();
  expect(await cache.get('b')).toBeNull();
  expect(await cache.get('c')).toBeNull();
  expect(await cache.get('')).toBe(2);
  expect(await cache.get('d')).toBe(5);
});

test('cache memory does not restart a map scan for each eviction', async () => {
  const cache = new MemoryCacheAdapter({ maxSize: 100 });

  for (let i = 0; i < 100; i++) {
    await cache.set(String(i), i);
  }

  cache.maxSize = 1;
  const keys = vi.spyOn(Map.prototype, 'keys');
  const write = cache.set('last', 100);
  const scans = keys.mock.calls.length;
  keys.mockRestore();
  await write;

  expect(scans).toBeLessThanOrEqual(1);
});

test('cache.wrap(expiresMs)', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(0);
  const fn = vi.fn();
  const cache = createCache(createMemoryCacheAdapter());

  function read() {
    return cache.wrap('foo', { expiresMs: 1 }, async () => {
      fn();
      return {};
    });
  }

  await read();
  now.mockReturnValue(1);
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

test('cache.decorate skips the JSON replacer for simple arguments', async () => {
  const cache = createCache(createMemoryCacheAdapter());
  const load = cache.decorate(
    { key: 'page' },
    (...args: unknown[]) => args.length,
  );
  const args = ['Ål', 0, true, null, undefined, NaN];
  const key = `page-${cache.hashKey(args)}`;
  await cache.set(key, 42);
  const stringify = vi.spyOn(JSON, 'stringify');

  const result = load(...args);
  const calls = stringify.mock.calls.slice();
  stringify.mockRestore();

  expect(await result).toBe(42);
  expect(calls).toEqual([[args]]);

  await load.clear(...args);

  expect(await cache.lookup(key)).toBeNull();
});

test('cache.decorate sorts nested keys even when a function supplies toJSON', async () => {
  const cache = createCache(createMemoryCacheAdapter());
  const load = cache.decorate({ key: 'search' }, (value: unknown) =>
    String(value),
  );
  const filters = Object.assign(() => 'unused', {
    toJSON: () => ({ by: { z: 2, a: 1 } }),
  });
  await cache.set('search-[{"by":{"a":1,"z":2}}]', 'cached');

  expect(await load(filters)).toBe('cached');
  expect(await load({ by: { z: 2, a: 1 } })).toBe('cached');
  await expect(load(1n)).rejects.toThrow(TypeError);
});

test.each([
  [null, 1],
  [{ expiresMs: 10 }, 2],
  [200, 1],
] as const)('cache.decorate(%s, fn)', async (options, expected) => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(0);
  const fn = vi.fn();
  const cache = createCache(createMemoryCacheAdapter());
  const bar = cache.decorate(options, async (value: string) => {
    fn(value);
    return value;
  });

  await bar('foo');
  await bar('foo');
  now.mockReturnValue(100);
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
  const bar = cache.decorate(
    { key: 'x'.repeat(250) },
    (value: string) => value,
  );

  await expect(bar('foo')).rejects.toThrow('Cache key exceeds 256 bytes');
});

test('cache.hashKey()', () => {
  const cache = createCache(createMemoryCacheAdapter());

  expect(cache.hashKey({ b: 2, a: 1 })).toEqual('{"a":1,"b":2}');
  expect(cache.hashKey({ a: '', b: null, c: 3 })).toEqual(
    '{"a":"","b":null,"c":3}',
  );
});

test.each([null, undefined])(
  'cache memory caches %s results in wrap and decorate',
  async (result) => {
    const cache = createCache(createMemoryCacheAdapter());
    const fn = vi.fn<(id?: number) => Promise<typeof result>>(
      async () => result,
    );
    const decorated = cache.decorate({ key: 'nullish' }, fn);

    expect(await cache.wrap('nullish', null, fn)).toBe(result);
    expect(await cache.wrap('nullish', null, fn)).toBe(result);
    expect(await decorated(1)).toBe(result);
    expect(await decorated(1)).toBe(result);

    expect(fn).toHaveBeenCalledTimes(2);
    expect(await cache.lookup('nullish')).toEqual({ value: result });
    expect(await cache.lookup('missing')).toEqual(null);
  },
);

test.each([null, undefined])(
  'cache redis caches %s results in wrap and decorate',
  async (result) => {
    const redis = createRedis();
    await redis.connect();

    const cache = createCache(
      createRedisCacheAdapter(redis, {
        keyPrefix: `test-cache-${randomUUID()}:`,
      }),
    );
    const fn = vi.fn<(id?: number) => Promise<typeof result>>(
      async () => result,
    );
    const decorated = cache.decorate({ key: 'nullish' }, fn);

    try {
      expect(await cache.wrap('nullish', 60_000, fn)).toBe(result);
      expect(await cache.wrap('nullish', 60_000, fn)).toBe(result);
      expect(await decorated(1)).toBe(result);
      expect(await decorated(1)).toBe(result);

      expect(fn).toHaveBeenCalledTimes(2);
      expect(await cache.get('nullish')).toBe(result);
      expect(await cache.lookup('nullish')).toEqual({ value: result });
      expect(await cache.lookup('missing')).toEqual(null);
    } finally {
      await cache.clear();
      await redis.close();
    }
  },
);

test('cache adapters validate expires and treat non-positive expires as immediate delete', async () => {
  const redis = createRedis();
  await redis.connect();

  const memoryCache = createCache(createMemoryCacheAdapter());
  const redisCache = createCache(
    createRedisCacheAdapter(redis, {
      keyPrefix: `test-cache-exp-${randomUUID()}:`,
    }),
  );

  try {
    for (const cache of [memoryCache, redisCache]) {
      for (const invalid of [NaN, Infinity, -Infinity]) {
        await expect(cache.set('k', 1, invalid)).rejects.toThrow(RangeError);
      }

      await cache.set('k', 'old');

      expect(await cache.get('k')).toBe('old');

      await cache.set('k', 'new', 0);

      expect(await cache.get('k')).toBeNull();

      await cache.set('k', 'old2');
      await cache.set('k', 'new2', -50);

      expect(await cache.get('k')).toBeNull();
    }

    // Fractional ms works in Redis (rounded up instead of failing PX)
    await redisCache.set('frac', 'ok', 1000.5);

    expect(await redisCache.get('frac')).toBe('ok');
  } finally {
    await redisCache.clear();
    await redis.close();
  }
});

test('cache.hashKey() handles __proto__ keys safely', () => {
  const cache = createCache(createMemoryCacheAdapter());
  const parsed = JSON.parse('{"__proto__":1,"a":2}');

  expect(cache.hashKey(parsed)).toBe('{"__proto__":1,"a":2}');
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('cache.wrap runs fn once for concurrent misses on the same key', async () => {
  const cache = createCache(createMemoryCacheAdapter());
  const gate = deferred<string>();
  const fn = vi.fn(() => gate.promise);

  const calls = [
    cache.wrap('hot', 60_000, fn),
    cache.wrap('hot', 60_000, fn),
    cache.wrap('hot', 60_000, fn),
  ];
  const other = cache.wrap('cold', 60_000, async () => 'other');

  await vi.waitFor(() => expect(fn).toHaveBeenCalledTimes(1));
  gate.resolve('value');

  expect(await Promise.all(calls)).toEqual(['value', 'value', 'value']);
  expect(await other).toBe('other');
  expect(fn).toHaveBeenCalledTimes(1);
  expect(await cache.get('hot')).toBe('value');
});

test('cache.decorate runs fn once for concurrent misses with the same arguments', async () => {
  const cache = createCache(createMemoryCacheAdapter());
  const fn = vi.fn(async (id: number) => ({ id }));
  const load = cache.decorate({ key: 'load' }, fn);

  const [a, b, c] = await Promise.all([load(1), load(1), load(2)]);

  expect(a).toEqual({ id: 1 });
  expect(b).toBe(a);
  expect(c).toEqual({ id: 2 });
  expect(fn).toHaveBeenCalledTimes(2);
});

test('cache.wrap shares errors with waiting callers, but does not cache them', async () => {
  const cache = createCache(createMemoryCacheAdapter());
  const gate = deferred<string>();
  const fn = vi.fn(() => gate.promise);

  const first = cache.wrap('flaky', null, fn);
  const second = cache.wrap('flaky', null, fn);
  await vi.waitFor(() => expect(fn).toHaveBeenCalledTimes(1));
  gate.reject(new Error('boom'));

  await expect(first).rejects.toThrow('boom');
  await expect(second).rejects.toThrow('boom');

  expect(await cache.wrap('flaky', null, async () => 'ok')).toBe('ok');
  expect(fn).toHaveBeenCalledTimes(1);
});

test.each([
  ['clear(key)', (cache: ReturnType<typeof createCache>) => cache.clear('k')],
  ['clear()', (cache: ReturnType<typeof createCache>) => cache.clear()],
  [
    'set(key)',
    (cache: ReturnType<typeof createCache>) => cache.set('k', 'set'),
  ],
])(
  'cache.wrap does not join a flight that started before %s',
  async (_, write) => {
    const cache = createCache(createMemoryCacheAdapter());
    const gate = deferred<string>();

    const before = cache.wrap('k', null, () => gate.promise);
    await write(cache);
    const after = await cache.wrap('k', null, async () => 'new');

    // The old load ends last; its stale result must not be stored.
    gate.resolve('old');

    expect(await before).toBe('old');
    expect(after).not.toBe('old');
    expect(await cache.get('k')).toBe(after);
  },
);

test('cache.decorate().clear drops the flight for its key', async () => {
  const cache = createCache(createMemoryCacheAdapter());
  const gate = deferred<string>();
  let next: () => Promise<string> = () => gate.promise;
  const load = cache.decorate({ key: 'drop' }, () => next());

  const before = load();
  await load.clear();
  next = async () => 'new';

  expect(await load()).toBe('new');

  gate.resolve('old');

  expect(await before).toBe('old');
  expect(await load()).toBe('new');
});

import { randomUUID } from 'node:crypto';

import { createRedis } from '../../redis.js';
import { MemoryTokenStorage, RedisTokenStorage } from '../tokenStorage.js';
import { type TokenStorage } from '../types.js';

test('MemoryTokenStorage expires tokens in seconds', async () => {
  vi.useFakeTimers();

  try {
    const storage = new MemoryTokenStorage();
    await storage.set('token', 'user', 1);

    vi.advanceTimersByTime(999);

    await expect(storage.get('token')).resolves.toEqual('user');

    vi.advanceTimersByTime(1);

    await expect(storage.get('token')).resolves.toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test('MemoryTokenStorage keeps touched and replaced tokens past their old expiry', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(0);
  const storage = new MemoryTokenStorage();
  await storage.set('session', 'user', 1);
  await storage.set('code', 'old', 1);

  now.mockReturnValue(500);
  await storage.touch('session', 60);
  await storage.set('code', 'new', 60);
  now.mockReturnValue(1000);

  for (let i = 0; i < 20; i++) {
    await storage.add(`challenge:${i}`, 'login', 1);
  }

  expect(await storage.get('session')).toBe('user');
  expect(await storage.get('code')).toBe('new');
});

test.each(['set', 'add', 'invalidate'] as const)(
  'MemoryTokenStorage.%s removes expired tokens that nobody reads',
  async (method) => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(0);
    const storage = new MemoryTokenStorage();

    for (let i = 0; i < 20; i++) {
      await storage.set(`session:${i}`, 'user', 60);
    }

    await storage.set('unanswered', 'login', 1);
    now.mockReturnValue(1000);

    // get() would remove the token itself.
    const remove = vi.spyOn(Map.prototype, 'delete');

    try {
      if (method === 'invalidate') {
        for (let i = 0; i < 20; i++) {
          await storage.invalidate(`session:${i}`);
        }
      } else {
        for (let i = 0; i < 40; i++) {
          await storage[method](`challenge:${i}`, 'login', 1);
        }
      }

      expect(remove).toHaveBeenCalledWith('unanswered');
    } finally {
      remove.mockRestore();
    }
  },
);

test('MemoryTokenStorage.compareAndSwap keeps expiry and ignores expired tokens', async () => {
  vi.useFakeTimers();

  try {
    const storage = new MemoryTokenStorage();
    await storage.set('token', 'a', 1);

    vi.advanceTimersByTime(500);

    await expect(storage.compareAndSwap('token', 'a', 'b')).resolves.toBe(true);

    vi.advanceTimersByTime(499);

    await expect(storage.get('token')).resolves.toEqual('b');

    vi.advanceTimersByTime(1);

    await expect(storage.compareAndSwap('token', 'b', 'c')).resolves.toBe(
      false,
    );
    await expect(storage.get('token')).resolves.toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

describe.each([
  [
    'MemoryTokenStorage',
    async () => [new MemoryTokenStorage(), async () => {}],
  ],
  [
    'RedisTokenStorage',
    async () => {
      const redis = createRedis();
      await redis.connect();
      return [
        new RedisTokenStorage(redis, `test-${randomUUID()}:`),
        () => redis.close(),
      ];
    },
  ],
] as const)('%s', (_, setup) => {
  let storage: TokenStorage;
  let teardown: () => Promise<void>;

  beforeEach(async () => {
    [storage, teardown] = (await setup()) as [
      TokenStorage,
      () => Promise<void>,
    ];
  });

  afterEach(async () => {
    await teardown();
  });

  test('add() stores only when there is no value', async () => {
    const results = await Promise.all(
      ['a', 'b', 'c'].map((value) => storage.add('token', value, 60)),
    );

    expect(results).toEqual([true, false, false]);
    await expect(storage.get('token')).resolves.toEqual('a');
  });

  test('swaps only when the current value matches', async () => {
    await expect(storage.compareAndSwap('missing', 'a', 'b')).resolves.toBe(
      false,
    );
    await expect(storage.get('missing')).resolves.toBeNull();

    await storage.set('token', 'a', 60);

    await expect(storage.compareAndSwap('token', 'x', 'b')).resolves.toBe(
      false,
    );
    await expect(storage.get('token')).resolves.toEqual('a');

    await expect(storage.compareAndSwap('token', 'a', 'b')).resolves.toBe(true);
    await expect(storage.get('token')).resolves.toEqual('b');
  });

  test('deletes when the new value is null', async () => {
    await storage.set('token', 'a', 60);

    await expect(storage.compareAndSwap('token', 'a', null)).resolves.toBe(
      true,
    );
    await expect(storage.get('token')).resolves.toBeNull();
  });

  test('only one concurrent swap from the same value wins', async () => {
    await storage.set('token', 'a', 60);
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        storage.compareAndSwap('token', 'a', null),
      ),
    );

    expect(results.filter(Boolean)).toHaveLength(1);
  });
});

test('MemoryTokenStorage.add replaces an expired token, and expires', async () => {
  vi.useFakeTimers();

  try {
    const storage = new MemoryTokenStorage();
    await storage.set('token', 'a', 1);

    vi.advanceTimersByTime(1000);

    await expect(storage.add('token', 'b', 1)).resolves.toBe(true);
    await expect(storage.get('token')).resolves.toEqual('b');

    vi.advanceTimersByTime(1000);

    await expect(storage.get('token')).resolves.toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test('RedisTokenStorage.add sets the expiry', async () => {
  const redis = createRedis();
  await redis.connect();

  try {
    const keyPrefix = `test-${randomUUID()}:`;
    const storage = new RedisTokenStorage(redis, keyPrefix);
    await storage.add('token', 'a', 60);

    const ttl = await redis.ttl(`${keyPrefix}token`);

    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60);
  } finally {
    await redis.close();
  }
});

test('RedisTokenStorage.compareAndSwap keeps expiry', async () => {
  const redis = createRedis();
  await redis.connect();

  try {
    const keyPrefix = `test-${randomUUID()}:`;
    const storage = new RedisTokenStorage(redis, keyPrefix);
    await storage.set('token', 'a', 60);

    await expect(storage.compareAndSwap('token', 'a', 'b')).resolves.toBe(true);

    const ttl = await redis.ttl(`${keyPrefix}token`);

    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60);
  } finally {
    await redis.close();
  }
});

test('MemoryTokenStorage.touch resets expiry and ignores expired tokens', async () => {
  vi.useFakeTimers();

  try {
    const storage = new MemoryTokenStorage();
    await storage.set('token', 'a', 1);

    vi.advanceTimersByTime(500);

    await expect(storage.touch('token', 1)).resolves.toBe(true);

    vi.advanceTimersByTime(999);

    await expect(storage.get('token')).resolves.toEqual('a');

    vi.advanceTimersByTime(1);

    await expect(storage.touch('token', 1)).resolves.toBe(false);
    await expect(storage.get('token')).resolves.toBeNull();
    await expect(storage.touch('missing', 1)).resolves.toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

test('RedisTokenStorage.touch resets expiry of existing tokens only', async () => {
  const redis = createRedis();
  await redis.connect();

  try {
    const keyPrefix = `test-${randomUUID()}:`;
    const storage = new RedisTokenStorage(redis, keyPrefix);
    await storage.set('token', 'a', 60);

    await expect(storage.touch('token', 600)).resolves.toBe(true);

    const ttl = await redis.ttl(`${keyPrefix}token`);

    expect(ttl).toBeGreaterThan(60);
    await expect(storage.get('token')).resolves.toEqual('a');

    await expect(storage.touch('missing', 600)).resolves.toBe(false);
    await expect(storage.get('missing')).resolves.toBeNull();
  } finally {
    await redis.close();
  }
});

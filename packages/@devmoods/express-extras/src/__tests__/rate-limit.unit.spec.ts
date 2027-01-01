import { config, overrideConfig } from '@devmoods/config';

import { type Request, type Response } from '../http/types.js';
import { rateLimit, type RateLimitOptions } from '../rate-limit.js';
import { type RedisClient } from '../redis.js';

function setup(options: Partial<RateLimitOptions> = {}) {
  const redis = {
    evalSha: vi.fn().mockResolvedValue([1, 1, 60_000]),
    del: vi.fn().mockResolvedValue(1),
    scan: vi.fn().mockResolvedValue({ cursor: '0', keys: [] }),
    unlink: vi.fn().mockResolvedValue(0),
  };
  const limiter = rateLimit(redis as unknown as RedisClient, {
    namespace: 'test-policy',
    ...options,
  });
  const setHeader = vi.fn();
  const next = vi.fn();
  const request = (req: Partial<Request> = { ip: '127.0.0.1' }) =>
    limiter(req as Request, { setHeader } as unknown as Response, next);
  return { redis, limiter, setHeader, next, request };
}

test.each([undefined, null, '', '  ', 1])(
  'rejects invalid namespace %s',
  (namespace) => {
    expect(() => setup({ namespace: namespace as string })).toThrow(
      'namespace must be',
    );
  },
);

test.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
  'rejects invalid max %s',
  (max) => {
    expect(() => setup({ max })).toThrow('max must be');
  },
);

test.each([
  0,
  -1,
  0.5,
  NaN,
  Infinity,
  Number.MAX_SAFE_INTEGER,
  Number.MAX_SAFE_INTEGER + 1,
])('rejects invalid window %s', (windowSizeInSeconds) => {
  expect(() => setup({ windowSizeInSeconds })).toThrow(
    'windowSizeInSeconds must be',
  );
});

test('uses default limits and the request IP', async () => {
  const { redis, request, setHeader, next } = setup();
  await request();

  expect(redis.evalSha).toHaveBeenCalledWith(expect.any(String), {
    keys: [`${config.REDIS_KEY_PREFIX}rate-limit:v2:test-policy:127.0.0.1`],
    arguments: ['100', '60000'],
  });
  expect(setHeader.mock.calls).toEqual([
    ['X-RateLimit-Limit', '100'],
    ['X-RateLimit-Remaining', '99'],
  ]);
  expect(next).toHaveBeenCalledExactlyOnceWith();
});

test('uses the fallback key when the IP is absent', async () => {
  const { redis, request } = setup();
  await request({});

  expect(redis.evalSha.mock.calls[0]![1].keys[0]).toBe(
    `${config.REDIS_KEY_PREFIX}rate-limit:v2:test-policy:unknown`,
  );
});

test('uses custom keys and isolates namespace delimiters', async () => {
  const { redis, request } = setup({
    namespace: 'auth:login',
    getKey: () => 'user:123',
    max: 2,
    windowSizeInSeconds: 5,
  });
  await request();

  expect(redis.evalSha.mock.calls[0]![1]).toEqual({
    keys: [`${config.REDIS_KEY_PREFIX}rate-limit:v2:auth%3Alogin:user:123`],
    arguments: ['2', '5000'],
  });
});

test.each([
  [1501, '2'],
  [0, '1'],
])('sets Retry-After for denied requests (TTL %s)', async (ttl, retryAfter) => {
  const { redis, request, next, setHeader } = setup({ max: 2 });
  redis.evalSha.mockResolvedValue([0, 3, ttl]);
  await request();

  expect(next).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ status: 429 }),
  );
  expect(setHeader).toHaveBeenCalledWith('X-RateLimit-Remaining', '0');
  expect(setHeader).toHaveBeenCalledWith('Retry-After', retryAfter);
});

test('forwards Redis errors without admitting the request', async () => {
  const { redis, request, next, setHeader } = setup();
  const error = new Error('Redis unavailable');
  redis.evalSha.mockRejectedValue(error);
  await request();

  expect(next).toHaveBeenCalledExactlyOnceWith(error);
  expect(setHeader).not.toHaveBeenCalled();
});

test('forwards key generation errors without touching Redis', async () => {
  const error = new Error('Cannot identify client');
  const { redis, request, next } = setup({
    getKey: () => {
      throw error;
    },
  });
  await request();

  expect(next).toHaveBeenCalledExactlyOnceWith(error);
  expect(redis.evalSha).not.toHaveBeenCalled();
});

test('clear uses the same namespace and propagates storage failures', async () => {
  const { redis, limiter } = setup({ namespace: 'auth:login' });
  await limiter.clear('user:123');

  expect(redis.del).toHaveBeenCalledExactlyOnceWith(
    `${config.REDIS_KEY_PREFIX}rate-limit:v2:auth%3Alogin:user:123`,
  );

  const error = new Error('Redis unavailable');
  redis.del.mockRejectedValue(error);

  await expect(limiter.clear('user:123')).rejects.toBe(error);
});

test('clearAll scans every page, skips empty batches, and counts actual deletions', async () => {
  const restore = overrideConfig({ REDIS_KEY_PREFIX: 'app:*?[x]\\:' });
  const { redis, limiter } = setup({ namespace: 'policy*' });
  restore();
  redis.scan
    .mockResolvedValueOnce({ cursor: '1', keys: [] })
    .mockResolvedValueOnce({ cursor: '2', keys: ['first', 'expired'] })
    .mockResolvedValueOnce({ cursor: '0', keys: ['first', 'last'] });
  redis.unlink.mockResolvedValueOnce(1).mockResolvedValueOnce(1);

  expect(await limiter.clearAll()).toBe(2);
  expect(redis.scan.mock.calls).toEqual(
    ['0', '1', '2'].map((cursor) => [
      cursor,
      { MATCH: 'app:\\*\\?\\[x\\]\\\\:rate-limit:v2:policy\\*:*', COUNT: 1000 },
    ]),
  );
  expect(redis.unlink.mock.calls).toEqual([
    [['first', 'expired']],
    [['first', 'last']],
  ]);
});

test.each(['scan', 'unlink'] as const)(
  'clearAll propagates %s errors',
  async (command) => {
    const { redis, limiter } = setup();
    redis.scan.mockResolvedValue({ cursor: '0', keys: ['key'] });
    const error = new Error('Redis unavailable');
    redis[command].mockRejectedValue(error);

    await expect(limiter.clearAll()).rejects.toBe(error);
  },
);

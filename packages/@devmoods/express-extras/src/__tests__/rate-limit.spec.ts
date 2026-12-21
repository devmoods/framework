import { randomUUID } from 'node:crypto';

import { config, overrideConfig } from '@devmoods/config';

import { type Request, type Response } from '../http/types.js';
import { before, route } from '../middleware.js';
import { rateLimit, type RateLimitOptions } from '../rate-limit.js';
import { createRedis } from '../redis.js';
import { createRouter } from '../router.js';
import { createTestClient } from '../vitest/index.js';

const redis = createRedis();
const otherRedis = createRedis();
const limiters: ReturnType<typeof rateLimit>[] = [];

beforeAll(async () => {
  await Promise.all([redis.connect(), otherRedis.connect()]);
});

afterEach(async () => {
  for (const limiter of limiters.splice(0)) {
    await limiter.clearAll();
  }
});

afterAll(async () => {
  await Promise.all([redis.close(), otherRedis.close()]);
});

function createLimiter(
  options: Partial<RateLimitOptions> = {},
  client = redis,
) {
  const namespace = `test:${randomUUID()}`;
  const limiter = rateLimit(client, { namespace, ...options });
  limiters.push(limiter);
  return limiter;
}

async function request(limiter: ReturnType<typeof rateLimit>, ip = 'test') {
  const headers: Record<string, string> = {};
  const next = vi.fn();
  await limiter(
    { ip } as Request,
    {
      setHeader: (name: string, value: string) => (headers[name] = value),
    } as unknown as Response,
    next,
  );

  expect(next).toHaveBeenCalledTimes(1);

  const error = next.mock.calls[0]![0];
  if (error && error.status !== 429) {
    throw error;
  }
  return { headers, status: error?.status ?? 200 };
}

function redisKey(namespace: string, key = 'test') {
  return `${config.REDIS_KEY_PREFIX}rate-limit:v2:${encodeURIComponent(namespace)}:${key}`;
}

test('rateLimit()', async () => {
  const middleware = createLimiter({ max: 2, getKey: () => 'test' });
  await middleware.clear('test');

  const app = createRouter();
  app.use(before());
  app.use(middleware);
  app.post(
    '/',
    route(() => {
      return 200;
    }),
  );

  const client = await createTestClient(app);

  let response = await client.post('/');

  await expect(response).toMatchResponse(200, expect.objectContaining({}));
  expect(response.headers.get('x-ratelimit-limit')).toEqual('2');
  expect(response.headers.get('x-ratelimit-remaining')).toEqual('1');

  response = await client.post('/');

  await expect(response).toMatchResponse(200, expect.objectContaining({}));
  expect(response.headers.get('x-ratelimit-limit')).toEqual('2');
  expect(response.headers.get('x-ratelimit-remaining')).toEqual('0');

  response = await client.post('/');

  await expect(response).toMatchResponse(429, expect.objectContaining({}));
  expect(response.headers.get('x-ratelimit-limit')).toEqual('2');
  expect(response.headers.get('x-ratelimit-remaining')).toEqual('0');
  expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0);

  await middleware.clearAll();

  response = await client.post('/');

  await expect(response).toMatchResponse(200, expect.objectContaining({}));
  expect(response.headers.get('x-ratelimit-limit')).toEqual('2');
  expect(response.headers.get('x-ratelimit-remaining')).toEqual('1');
});

test.each([false, true])(
  'enforces a shared quota under concurrency (warm=%s)',
  async (warm) => {
    const namespace = `concurrent:${randomUUID()}`;
    const options = { namespace, max: 4 };
    const first = createLimiter(options);
    const second = createLimiter(options, otherRedis);
    if (warm) {
      await request(first);
    }

    const results = await Promise.all(
      Array.from({ length: 80 }, (_, i) => request(i % 2 ? first : second)),
    );
    const accepted = results.filter(({ status }) => status === 200);

    expect(accepted).toHaveLength(warm ? 3 : 4);
    expect(results.filter(({ status }) => status === 429)).toHaveLength(
      warm ? 77 : 76,
    );
    expect(
      accepted
        .map(({ headers }) => Number(headers['X-RateLimit-Remaining']))
        .sort((a, b) => a - b),
    ).toEqual(warm ? [0, 1, 2] : [0, 1, 2, 3]);
    expect(await redis.get(redisKey(namespace))).toBe('4');
    expect(await redis.pTTL(redisKey(namespace))).toBeGreaterThan(0);
  },
);

test('expires windows without extending them on accepted or rejected requests', async () => {
  const namespace = `expiry:${randomUUID()}`;
  const limiter = createLimiter({ namespace, max: 2, windowSizeInSeconds: 60 });
  await request(limiter);
  const key = redisKey(namespace);
  await redis.pExpire(key, 1000);

  expect((await request(limiter)).status).toBe(200);

  const ttl = await redis.pTTL(key);

  expect(ttl).toBeGreaterThan(0);
  expect(ttl).toBeLessThanOrEqual(1000);

  const rejected = await request(limiter);

  expect(rejected.status).toBe(429);
  expect(rejected.headers['Retry-After']).toBe('1');
  expect(await redis.pTTL(key)).toBeLessThanOrEqual(ttl);
  expect(await redis.get(key)).toBe('2');

  await redis.pExpire(key, 1);
  await vi.waitFor(async () => expect(await redis.exists(key)).toBe(0));

  expect((await request(limiter)).status).toBe(200);
  expect(await redis.get(key)).toBe('1');
  expect(await redis.pTTL(key)).toBeGreaterThan(1000);
});

test.each(['1', '2'])(
  'repairs missing TTLs without resetting usage (count=%s)',
  async (count) => {
    const namespace = `repair:${randomUUID()}`;
    const limiter = createLimiter({ namespace, max: 2 });
    await redis.set(redisKey(namespace), count);

    expect(await redis.pTTL(redisKey(namespace))).toBe(-1);
    expect((await request(limiter)).status).toBe(count === '1' ? 200 : 429);
    expect(await redis.get(redisKey(namespace))).toBe('2');
    expect(await redis.pTTL(redisKey(namespace))).toBeGreaterThan(0);
  },
);

test('isolates counters, windows, clear and clearAll by namespace', async () => {
  const namespace = `isolation:${randomUUID()}`;
  const first = createLimiter({ namespace, max: 1, windowSizeInSeconds: 3600 });
  const secondName = `${namespace}:other`;
  const second = createLimiter({
    namespace: secondName,
    max: 2,
    windowSizeInSeconds: 60,
  });
  await request(first);

  expect((await request(second)).status).toBe(200);
  expect((await request(second)).status).toBe(200);
  expect((await request(second)).status).toBe(429);
  expect(await redis.pTTL(redisKey(namespace))).toBeGreaterThan(60_000);
  expect(await redis.pTTL(redisKey(secondName))).toBeLessThanOrEqual(60_000);

  await second.clear('test');

  expect((await request(first)).status).toBe(429);
  expect((await request(second)).status).toBe(200);

  await request(second, 'another-client');

  expect(await second.clearAll()).toBe(2);
  expect(await second.clearAll()).toBe(0);
  expect((await request(first)).status).toBe(429);
  expect((await request(second)).status).toBe(200);
});

test('namespace delimiters and glob characters cannot clear another policy or app', async () => {
  const id = randomUUID();
  const restore = overrideConfig({ REDIS_KEY_PREFIX: `${id}:*?[x]\\:` });
  const namespace = 'policy:*?[x]\\';
  const first = createLimiter({ namespace });
  const second = createLimiter({ namespace: `${namespace}:nested` });
  const foreignKey = `${id}:foreign:rate-limit:v2:policy:other`;
  try {
    await request(first, 'nested:client');
    await request(second, 'client');
    await redis.set(foreignKey, '1', { expiration: { type: 'EX', value: 60 } });

    expect(await first.clearAll()).toBe(1);
    expect(await redis.get(redisKey(`${namespace}:nested`, 'client'))).toBe(
      '1',
    );
    expect(await redis.get(foreignKey)).toBe('1');
  } finally {
    await redis.del(foreignKey);
    restore();
  }
});

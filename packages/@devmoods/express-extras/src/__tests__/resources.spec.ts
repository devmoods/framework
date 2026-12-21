import { TimeoutError } from '@devmoods/fetch';

import { impress } from '../listen.js';
import { getLogger } from '../logger.js';
import { type RedisClient } from '../redis.js';
import { type AppResource, resources, withResources } from '../resources.js';
import { createTestClient } from '../vitest/testClient.js';

async function terminate(app: ReturnType<typeof impress>) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const terminating = app.terminate();
    await vi.advanceTimersByTimeAsync(1000);
    vi.useRealTimers();
    await terminating;
  } finally {
    vi.useRealTimers();
  }
}

let exit: ReturnType<typeof vi.fn>;

beforeEach(() => {
  exit = vi.fn();
  vi.spyOn(process, 'exit').mockImplementation(exit as never);
});

/** A resource that writes each call to `events`. */
function recorder(
  events: string[],
  name: string,
  extra: Partial<AppResource> = {},
): AppResource {
  return {
    name,
    async start() {
      events.push(`start ${name}`);
    },
    async beforeShutdown() {
      events.push(`beforeShutdown ${name}`);
    },
    async stop() {
      events.push(`stop ${name}`);
    },
    async afterShutdown() {
      events.push(`afterShutdown ${name}`);
    },
    ...extra,
  };
}

test('starts in list order and stops in reverse, around the hooks of impress()', async () => {
  const events: string[] = [];
  const app = impress({
    resources: [recorder(events, 'a'), { name: 'b' }, recorder(events, 'c')],
    onStart: () => void events.push('onStart'),
    beforeShutdown: () => void events.push('beforeShutdown'),
    onShutdown: () => void events.push('onShutdown'),
    afterShutdown: () => void events.push('afterShutdown'),
  });
  app.server.on('close', () => events.push('server closed'));

  await app.start();
  await terminate(app);

  expect(events).toEqual([
    'start a',
    'start c',
    'onStart',
    'beforeShutdown',
    'beforeShutdown c',
    'beforeShutdown a',
    'server closed',
    'onShutdown',
    'stop c',
    'stop a',
    'afterShutdown',
    'afterShutdown c',
    'afterShutdown a',
  ]);
  expect(exit).toHaveBeenCalledWith(0);
});

test('a failed start stops the resources that started, and only those', async () => {
  const events: string[] = [];
  const app = impress({
    resources: [
      recorder(events, 'a'),
      recorder(events, 'b', {
        async start() {
          throw new Error('b is down');
        },
      }),
      recorder(events, 'c'),
    ],
  });

  const logError = vi
    .spyOn(getLogger('resources'), 'error')
    .mockImplementation(() => {});

  await expect(app.start()).rejects.toThrow('b is down');
  expect(events).toEqual(['start a', 'stop a']);
  expect(app.server.listening).toBe(false);
  expect(logError).toHaveBeenCalledWith(
    new Error('b is down'),
    'start of b failed',
  );

  // Nothing is left started, so start() can try again.
  events.length = 0;

  await expect(app.start()).rejects.toThrow('b is down');
  expect(events).toEqual(['start a', 'stop a']);
});

test('a failed onStart() stops the resources', async () => {
  const events: string[] = [];
  const app = impress({
    resources: [recorder(events, 'a'), recorder(events, 'b')],
    onStart() {
      throw new Error('no secret');
    },
  });

  await expect(app.start()).rejects.toThrow('no secret');
  expect(events).toEqual(['start a', 'start b', 'stop b', 'stop a']);
});

test('start() twice starts the resources once, and a failed second call leaves them', async () => {
  const events: string[] = [];
  const app = impress({ resources: [recorder(events, 'a')] });

  await app.start();

  // Already listening.
  await expect(app.start()).rejects.toThrow();
  expect(events).toEqual(['start a']);

  await terminate(app);

  expect(events).toEqual([
    'start a',
    'beforeShutdown a',
    'stop a',
    'afterShutdown a',
  ]);
});

test('shutdown goes on when a resource fails, and exits with 1', async () => {
  const events: string[] = [];
  const destroy = vi.fn(() => {
    throw new Error('destroy failed too');
  });
  const app = impress({
    resources: [
      recorder(events, 'a'),
      recorder(events, 'slow', {
        stop: () => new Promise<void>(() => {}),
        stopTimeoutMs: 10,
        destroy: () => void events.push('destroy slow'),
      }),
      recorder(events, 'broken', {
        async beforeShutdown() {
          throw new Error('beforeShutdown failed');
        },
        async stop() {
          throw new Error('stop failed');
        },
        destroy,
        async afterShutdown() {
          throw new Error('afterShutdown failed');
        },
      }),
    ],
  });

  await app.start();
  await terminate(app);

  expect(events).toEqual([
    'start a',
    'start slow',
    'start broken',
    'beforeShutdown slow',
    'beforeShutdown a',
    'destroy slow',
    'stop a',
    'afterShutdown slow',
    'afterShutdown a',
  ]);
  expect(destroy).toHaveBeenCalledOnce();
  expect(exit).toHaveBeenCalledWith(1);
});

test('a failing hook of impress() does not skip the resources', async () => {
  const events: string[] = [];
  const fail = (name: string) => async () => {
    events.push(name);
    throw new Error(`${name} failed`);
  };
  const app = impress({
    resources: [recorder(events, 'a')],
    beforeShutdown: fail('beforeShutdown'),
    onShutdown: fail('onShutdown'),
    afterShutdown: fail('afterShutdown'),
  });

  await app.start();
  await terminate(app);

  expect(events).toEqual([
    'start a',
    'beforeShutdown',
    'beforeShutdown a',
    'onShutdown',
    'stop a',
    'afterShutdown',
    'afterShutdown a',
  ]);
  expect(exit).toHaveBeenCalledWith(1);
});

test('a stop() without a deadline is waited for', async () => {
  const events: string[] = [];
  const app = impress({
    resources: [
      recorder(events, 'a', {
        stop: () =>
          new Promise<void>((resolve) =>
            setTimeout(() => {
              events.push('stop a');
              resolve();
            }, 20),
          ),
      }),
    ],
  });

  await app.start();
  await terminate(app);

  expect(events).toContain('stop a');
  expect(exit).toHaveBeenCalledWith(0);
});

test('a signal before the app listens skips the stops', async () => {
  const events: string[] = [];
  const app = impress({
    resources: [recorder(events, 'a')],
    async onStart() {
      await app.terminate();
    },
  });

  await app.start();
  await app.stop();

  expect(events).toEqual(['start a', 'afterShutdown a']);
  expect(exit).toHaveBeenCalledWith(0);
});

test.each([-1, Number.NaN, 2 ** 31])(
  'impress() throws on a bad timeout (%s)',
  (ms) => {
    expect(() => impress({ healthCheckTimeoutMs: ms })).toThrow(
      'healthCheckTimeoutMs must be from 0',
    );
    expect(() =>
      impress({ resources: [{ name: 'a', stopTimeoutMs: ms }] }),
    ).toThrow('stopTimeoutMs of a must be from 0');
  },
);

describe('/health', () => {
  async function getHealth(app: ReturnType<typeof impress>, path = '/health') {
    await using client = await createTestClient(app, {
      retryOn: () => () => false,
    });
    const response = await client.get<{ meta?: unknown }>(path);
    return { status: response.status, meta: response.jsonData?.meta };
  }

  test('runs the checks of all resources, and keeps the meta of healthCheck()', async () => {
    const check = vi.fn(async () => 'ignored');
    const app = impress({
      resources: [
        { name: 'a', healthCheck: check },
        { name: 'b', healthCheck: check },
        { name: 'c' },
      ],
      healthCheck: async () => ({ version: 1 }),
    });

    expect(await getHealth(app, '/health/live')).toEqual({
      status: 200,
      meta: { version: 1 },
    });
    expect(check).toHaveBeenCalledTimes(2);
    expect(check).toHaveBeenCalledWith('live');
  });

  test('answers /health and /health/, not /health//', async () => {
    const app = impress();

    expect((await getHealth(app)).status).toBe(200);
    expect((await getHealth(app, '/health/')).status).toBe(200);
    expect((await getHealth(app, '/health//')).status).toBe(404);
    expect((await getHealth(app, '/health/live//')).status).toBe(404);
  });

  test('fails when one resource fails', async () => {
    const app = impress({
      resources: [
        { name: 'a', healthCheck: async () => {} },
        {
          name: 'b',
          healthCheck: async () => {
            throw new Error('b is down');
          },
        },
      ],
    });

    expect((await getHealth(app)).status).toBe(503);
  });

  test('fails when the checks are not done in healthCheckTimeoutMs', async () => {
    const app = impress({
      healthCheckTimeoutMs: 10,
      resources: [{ name: 'a', healthCheck: () => new Promise(() => {}) }],
    });

    expect((await getHealth(app)).status).toBe(503);
  });
});

describe('resources', () => {
  test('postgres() pings and ends', async () => {
    const postgres = {
      query: vi.fn(async () => []),
      end: vi.fn(async () => {}),
    };
    const resource = resources.postgres(postgres as never);

    await resource.healthCheck!('ready');
    await resource.stop!();

    expect(resource.name).toBe('postgres');
    expect(postgres.query).toHaveBeenCalledWith('SELECT 1');
    expect(postgres.end).toHaveBeenCalledOnce();
  });

  test('redis() connects, pings and closes', async () => {
    let isOpen = false;
    const redis = {
      connect: vi.fn(async () => {
        isOpen = true;
      }),
      ping: vi.fn(async () => 'PONG'),
      close: vi.fn(async () => {
        isOpen = false;
      }),
      destroy: vi.fn(),
      get isOpen() {
        return isOpen;
      },
    };
    const resource = resources.redis(redis as unknown as RedisClient);

    await resource.start!();

    expect(await resource.healthCheck!('ready')).toBe('PONG');

    await resource.stop!();

    expect(redis.connect).toHaveBeenCalledOnce();
    expect(redis.close).toHaveBeenCalledOnce();
    expect(redis.destroy).not.toHaveBeenCalled();
  });

  test('redis() gives up connecting after connectTimeoutMs', async () => {
    const redis = {
      connect: () => new Promise(() => {}),
      destroy: vi.fn(),
    };
    const resource = resources.redis(redis as unknown as RedisClient, {
      connectTimeoutMs: 10,
    });

    const error = await resource.start!().then(
      () => undefined,
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(TimeoutError);
    expect(error).toHaveProperty('message', 'Redis did not connect in 10 ms');
    expect(redis.destroy).toHaveBeenCalledOnce();
  });

  test('redis() destroys the client when close takes longer than stopTimeoutMs', async () => {
    const redis = {
      isOpen: true,
      close: () => new Promise(() => {}),
      destroy: vi.fn(),
    };
    const resource = resources.redis(redis as unknown as RedisClient, {
      stopTimeoutMs: 10,
    });

    await expect(resource.stop!()).rejects.toThrow(
      'redis: not closed in 10 ms, the client was destroyed',
    );
    expect(redis.destroy).toHaveBeenCalledOnce();
  });

  test.each([-1, Number.NaN, Infinity])(
    'redis() throws on a bad timeout (%s)',
    (ms) => {
      const redis = {} as RedisClient;

      expect(() => resources.redis(redis, { connectTimeoutMs: ms })).toThrow(
        'resources.redis: connectTimeoutMs must be from 0',
      );
      expect(() => resources.redis(redis, { stopTimeoutMs: ms })).toThrow(
        'resources.redis: stopTimeoutMs must be from 0',
      );
    },
  );

  test('worker() starts and stops, with a deadline', async () => {
    const worker = {
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
    };

    const resource = resources.worker(worker);
    await resource.start!();
    await resource.stop!();

    expect(worker.start).toHaveBeenCalledOnce();
    expect(worker.stop).toHaveBeenCalledOnce();
    expect(resource.stopTimeoutMs).toBe(10_000);
    expect(resources.worker(worker, { stopTimeoutMs: 5 }).stopTimeoutMs).toBe(
      5,
    );
  });
});

describe('withResources()', () => {
  test('starts in order, runs fn, and shuts down in reverse', async () => {
    const events: string[] = [];
    const result = await withResources(
      [recorder(events, 'a'), { name: 'b' }, recorder(events, 'c')],
      async () => {
        events.push('fn');
        return 42;
      },
    );

    expect(result).toBe(42);
    expect(events).toEqual([
      'start a',
      'start c',
      'fn',
      'beforeShutdown c',
      'beforeShutdown a',
      'stop c',
      'stop a',
      'afterShutdown c',
      'afterShutdown a',
    ]);
  });

  test('shuts down when fn throws, and throws the error of fn', async () => {
    const events: string[] = [];
    const error = new Error('fn failed');

    await expect(
      withResources(
        [
          recorder(events, 'a', {
            stop: () => Promise.reject(new Error('stop failed')),
          }),
        ],
        () => {
          throw error;
        },
      ),
    ).rejects.toBe(error);

    expect(events).toEqual(['start a', 'beforeShutdown a', 'afterShutdown a']);
  });

  test('a failed start stops the ones that started, and fn does not run', async () => {
    const events: string[] = [];
    const fn = vi.fn();
    const error = new Error('no connection');
    const logError = vi
      .spyOn(getLogger('resources'), 'error')
      .mockImplementation(() => {});

    await expect(
      withResources(
        [
          recorder(events, 'a'),
          recorder(events, 'b', { start: () => Promise.reject(error) }),
          recorder(events, 'c'),
        ],
        fn,
      ),
    ).rejects.toBe(error);

    expect(fn).not.toHaveBeenCalled();
    expect(events).toEqual(['start a', 'stop a']);
    expect(logError).toHaveBeenCalledWith(error, 'start of b failed');
  });

  test('a Redis that does not connect fails with a TimeoutError that names Redis', async () => {
    const logError = vi
      .spyOn(getLogger('resources'), 'error')
      .mockImplementation(() => {});
    const redis = {
      connect: () => new Promise(() => {}),
      destroy: vi.fn(),
    };
    const fn = vi.fn();

    const error = await withResources(
      [
        resources.redis(redis as unknown as RedisClient, {
          connectTimeoutMs: 10,
        }),
      ],
      fn,
    ).then(
      () => undefined,
      (reason: unknown) => reason,
    );

    expect(error).toBeInstanceOf(TimeoutError);
    expect(error).toHaveProperty('message', 'Redis did not connect in 10 ms');
    expect(logError).toHaveBeenCalledWith(error, 'start of redis failed');
    expect(fn).not.toHaveBeenCalled();
  });

  test('runs all shutdown steps when some fail, then names the ones that failed', async () => {
    const events: string[] = [];
    const destroy = vi.fn();

    await expect(
      withResources(
        [
          recorder(events, 'a', {
            afterShutdown: () => Promise.reject(new Error('flush failed')),
          }),
          recorder(events, 'b', {
            beforeShutdown: () => Promise.reject(new Error('close failed')),
            stop: () => Promise.reject(new Error('stop failed')),
            destroy,
          }),
          recorder(events, 'c'),
        ],
        () => 'ok',
      ),
    ).rejects.toThrow('Shutdown of b, a failed, see the log');

    expect(destroy).toHaveBeenCalledOnce();
    expect(events).toEqual([
      'start a',
      'start b',
      'start c',
      'beforeShutdown c',
      'beforeShutdown a',
      'stop c',
      'stop a',
      'afterShutdown c',
      'afterShutdown b',
    ]);
  });

  test('throws on a bad stopTimeoutMs before anything starts', async () => {
    const start = vi.fn();

    await expect(
      withResources([{ name: 'a', start, stopTimeoutMs: -1 }], () => {}),
    ).rejects.toThrow('stopTimeoutMs of a must be from 0');
    expect(start).not.toHaveBeenCalled();
  });
});

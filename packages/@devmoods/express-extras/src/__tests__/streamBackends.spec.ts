import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

import { config } from '@devmoods/config';
import { createPostgres, type Postgres } from '@devmoods/postgres';
import { type } from 'arktype';
import { type Mock } from 'vitest';

import { outOfModel } from './pubsubOutOfModel.js';

import {
  createEventStream,
  type EventStreamBackend,
  type EventStreamSubscriber,
  MemoryEventStreamBackend,
  PostgresEventStreamBackend,
  RedisEventStreamBackend,
} from '../channels.js';
import { createRedis, type RedisClient } from '../redis.js';

const backends = ['memory', 'redis', 'postgres'];

// Redis and Postgres can take more than the default 1s when the machine is
// busy, such as when the whole workspace runs its tests at once. A test can
// wait more than once, so it gets well over the 5s of one wait.
vi.setConfig({ testTimeout: 15_000 });

function waitFor<T>(callback: () => T | Promise<T>) {
  return vi.waitFor(callback, { timeout: 5000 });
}

describe.each(backends)('%s event stream backend', (name) => {
  let backend: EventStreamBackend;
  let redis: RedisClient | undefined;
  let postgres: Postgres | undefined;
  let namespace: string;
  const subscribers = new Set<EventStreamSubscriber>();
  const cleanup = new Set<() => Promise<void>>();
  // Redis counts connections, and all subscribers of a backend share one.
  const subscriberCount = (count: number) =>
    name === 'postgres'
      ? undefined
      : name === 'redis'
        ? Math.min(count, 1)
        : count;

  beforeEach(async () => {
    if (name === 'redis') {
      redis = createRedis();
      await redis.connect();
      backend = new RedisEventStreamBackend(redis);
    } else if (name === 'postgres') {
      // No schema is needed; use the maintenance database available in CI.
      postgres = createPostgres({
        url: new URL('/postgres', config.POSTGRES_URL).toString(),
        connectionTimeoutMillis: 1000,
      });
      namespace = randomUUID();
      backend = new PostgresEventStreamBackend(postgres, { namespace });
    } else {
      backend = new MemoryEventStreamBackend();
    }
  });

  afterEach(async () => {
    for (const close of cleanup) {
      await close();
    }
    cleanup.clear();
    for (const subscriber of subscribers) {
      subscriber.close();
    }
    subscribers.clear();
    if (redis?.isOpen) {
      await redis.close();
    }
    await postgres?.end();
  });

  const createSubscriber = async () => {
    const subscriber = await backend.createSubscriber();
    subscribers.add(subscriber);
    return subscriber;
  };

  test('routes messages to matching subscribers and returns counts when available', async () => {
    const first = await createSubscriber();
    const second = await createSubscriber();
    const firstListener = vi.fn();
    const additionalListener = vi.fn();
    const secondListener = vi.fn();

    await first.subscribe(['one', 'two', 'one'], firstListener);
    await first.subscribe(['one'], firstListener);
    await first.subscribe(['one'], additionalListener);
    await second.subscribe(['two'], secondListener);

    expect(await backend.publish('missing', 'ignored')).toBe(
      subscriberCount(0),
    );
    expect(await backend.publish('one', 'first')).toBe(subscriberCount(1));
    expect(await backend.publish('two', 'second')).toBe(subscriberCount(2));

    await waitFor(() => {
      expect(firstListener.mock.calls.map(([message]) => message)).toEqual([
        'first',
        'second',
      ]);
      expect(additionalListener.mock.calls.map(([message]) => message)).toEqual(
        ['first'],
      );
      expect(secondListener.mock.calls.map(([message]) => message)).toEqual([
        'second',
      ]);
    });
  });

  test('close() closes open subscribers and rejects new ones', async () => {
    // Nothing is open yet.
    const empty = await createSubscriber();
    empty.close();

    const onError = vi.fn();
    const listener = vi.fn();
    const subscriber = await backend.createSubscriber({ onError });
    subscribers.add(subscriber);
    await subscriber.subscribe(['one'], listener);

    await backend.close!();

    expect(onError).toHaveBeenCalledExactlyOnceWith(
      new Error('Event stream backend is closed'),
    );
    await expect(backend.createSubscriber()).rejects.toThrow(
      'Event stream backend is closed',
    );
    await expect(subscriber.subscribe(['two'], listener)).rejects.toThrow();

    // Closing again, or closing the subscriber, does nothing.
    await backend.close!();
    subscriber.close();

    expect(onError).toHaveBeenCalledOnce();

    await backend.publish('one', 'after close');
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(listener).not.toHaveBeenCalled();
  });

  test('does not replay messages published before subscription', async () => {
    expect(await backend.publish('one', 'before')).toBe(subscriberCount(0));

    const subscriber = await createSubscriber();
    const listener = vi.fn();
    await subscriber.subscribe([], listener);

    expect(await backend.publish('one', 'still before')).toBe(
      subscriberCount(0),
    );

    await subscriber.subscribe(['one'], listener);

    expect(await backend.publish('one', 'after')).toBe(subscriberCount(1));

    await waitFor(() => {
      expect(listener.mock.calls.map(([message]) => message)).toEqual([
        'after',
      ]);
    });
  });

  test('closing a subscriber removes all its subscriptions', async () => {
    const first = await createSubscriber();
    const second = await createSubscriber();
    const listener = vi.fn();
    await first.subscribe(['one', 'two'], listener);
    await second.subscribe(['two'], listener);

    first.close();
    first.close();
    subscribers.delete(first);

    await waitFor(async () => {
      expect(await backend.publish('one', 'ignored')).toBe(subscriberCount(0));
      expect(await backend.publish('two', 'remaining')).toBe(
        subscriberCount(1),
      );
    });
    for (const channels of [['one'], ['new'], []]) {
      await expect(first.subscribe(channels, listener)).rejects.toThrow(
        'Subscriber is closed',
      );
    }
  });

  test('streams events, heartbeats and shutdown between streams sharing a backend', async () => {
    const schema = type({ id: 'number', type: "'A'" });
    const publisher = createEventStream(backend, { schema });
    const stream = createEventStream(backend, {
      schema,
      heartbeatInterval: 20,
    });
    const { request, response } = createMockStream();
    const next = vi.fn();
    cleanup.add(() => stream.close());

    await stream.sse({ channels: async () => ['one'] })(
      request as any,
      response as any,
      next,
    );

    expect(next).not.toHaveBeenCalled();
    expect(response.writeHead).toHaveBeenCalledWith(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    expect(response.write).toHaveBeenCalledWith('retry: 10000\n');
    expect(await publisher.publish('other', { id: 1, type: 'A' })).toBe(
      subscriberCount(0),
    );
    expect(await publisher.publish('one', { id: 2, type: 'A' })).toBe(
      subscriberCount(1),
    );

    await waitFor(() => {
      expect(response.write).toHaveBeenCalledWith(
        'id: 2\nevent: data\ndata: {"id":2,"type":"A"}\n\n',
      );
      expect(response.write).toHaveBeenCalledWith(
        'event: heartbeat\ndata: ping\n\n',
      );
    });

    // Stream channels must also work directly through the backend contract.
    expect(await backend.publish('one', '{"id":3,"type":"A"}')).toBe(
      subscriberCount(1),
    );

    await waitFor(() => {
      expect(response.write).toHaveBeenCalledWith(
        'id: 3\nevent: data\ndata: {"id":3,"type":"A"}\n\n',
      );
    });

    await stream.close();

    expect(response.write).toHaveBeenLastCalledWith(
      'event: close\ndata: shutdown\n\n',
    );
    expect(response.end).toHaveBeenCalledOnce();
    expect(response.listenerCount('close')).toBe(0);
    expect(response.listenerCount('finish')).toBe(0);
    expect(request.listenerCount('aborted')).toBe(0);
    expect(request.socket.listenerCount('error')).toBe(0);

    await waitFor(async () => {
      expect(await publisher.publish('one', { id: 3, type: 'A' })).toBe(
        subscriberCount(0),
      );
    });
  });

  test.each(['abort', 'close'])('cleans up after client %s', async (event) => {
    const stream = createEventStream(backend, {
      schema: type({ type: "'A'" }),
    });
    cleanup.add(() => stream.close());
    const { request, response } = createMockStream();
    const next = vi.fn();

    await stream.sse({ channels: () => ['one'] })(
      request as any,
      response as any,
      next,
    );

    expect(next).not.toHaveBeenCalled();
    expect(await stream.publish('one', { type: 'A' })).toBe(subscriberCount(1));

    await waitFor(() => {
      expect(response.write).toHaveBeenCalledWith(
        'event: data\ndata: {"type":"A"}\n\n',
      );
    });

    if (event === 'abort') {
      request.emit('aborted');
    } else {
      response.emit('close');
    }
    await waitFor(async () => {
      expect(await stream.publish('one', { type: 'A' })).toBe(
        subscriberCount(0),
      );
    });
    await stream.close();

    expect(response.end).not.toHaveBeenCalled();
    expect(response.write).toHaveBeenCalledTimes(2);
  });

  test.runIf(name === 'postgres')(
    'shares one connection outside the pool between subscribers',
    async () => {
      const pool = postgres!.getCurrentPool();
      const connectClient = vi.spyOn(postgres!, 'connectClient');
      const listeners = [vi.fn(), vi.fn(), vi.fn()];

      for (const listener of listeners) {
        const subscriber = await createSubscriber();
        await subscriber.subscribe(['one'], listener);
      }

      expect(connectClient).toHaveBeenCalledOnce();

      const client = await connectClient.mock.results[0]!.value;

      expect(pool.totalCount).toBe(0);

      await backend.publish('one', 'shared');
      await waitFor(() => {
        for (const listener of listeners) {
          expect(listener).toHaveBeenCalledExactlyOnceWith('shared');
        }
      });

      // Only the connection used by publish() is in the pool.
      expect(pool.totalCount).toBe(1);

      const ended = new Promise((resolve) => client.once('end', resolve));

      for (const subscriber of subscribers) {
        subscriber.close();
      }
      subscribers.clear();
      await ended;
    },
  );

  test.runIf(name === 'redis')(
    'shares one connection between subscribers and unsubscribes unused channels',
    async () => {
      const wire = (channel: string) =>
        `${config.REDIS_KEY_PREFIX}events:${channel}`;

      const numSub = async () =>
        redis!.pubSubNumSub([wire('one'), wire('two')]);
      const duplicate = vi.spyOn(redis!, 'duplicate');
      const first = await createSubscriber();
      const second = await createSubscriber();
      const firstListener = vi.fn();
      const secondListener = vi.fn();
      await Promise.all([
        first.subscribe(['one', 'two'], firstListener),
        second.subscribe(['one'], secondListener),
      ]);

      expect(duplicate).toHaveBeenCalledOnce();
      expect(await numSub()).toEqual({ [wire('one')]: 1, [wire('two')]: 1 });

      first.close();
      await waitFor(async () =>
        expect(await numSub()).toEqual({ [wire('one')]: 1, [wire('two')]: 0 }),
      );

      expect(await backend.publish('one', 'shared')).toBe(1);

      await waitFor(() =>
        expect(secondListener).toHaveBeenCalledExactlyOnceWith('shared'),
      );

      expect(firstListener).not.toHaveBeenCalled();

      second.close();
      await waitFor(async () =>
        expect(await numSub()).toEqual({ [wire('one')]: 0, [wire('two')]: 0 }),
      );
      const third = await createSubscriber();
      await third.subscribe(['one'], vi.fn());

      expect(duplicate).toHaveBeenCalledTimes(2);
    },
  );

  test.runIf(name === 'redis')(
    'unsubscribes a channel whose last subscriber closes during SUBSCRIBE',
    async () => {
      const wire = `${config.REDIS_KEY_PREFIX}events:one`;
      const keep = await createSubscriber();
      await keep.subscribe(['two'], vi.fn());
      const closing = await createSubscriber();
      const subscribing = closing.subscribe(['one'], vi.fn());
      closing.close();

      await expect(subscribing).rejects.toThrow('Subscriber is closed');

      await waitFor(async () =>
        expect(await redis!.pubSubNumSub([wire])).toEqual({ [wire]: 0 }),
      );
      // Still 0 after more round trips on the shared connection.
      await keep.subscribe(['three'], vi.fn());

      expect(await redis!.pubSubNumSub([wire])).toEqual({ [wire]: 0 });
    },
  );

  test.runIf(name === 'postgres')(
    'publishes between backend instances on commit, but not rollback',
    async () => {
      const publisher = new PostgresEventStreamBackend(postgres!, {
        namespace,
      });
      const isolatedPublisher = new PostgresEventStreamBackend(postgres!, {
        namespace: `${namespace}-other`,
      });
      const subscriber = await createSubscriber();
      const listener = vi.fn();
      const channel = 'long channel with quotes " and Unicode 🔔'.repeat(10);
      await subscriber.subscribe([channel], listener);
      await isolatedPublisher.publish(channel, 'isolated');

      await postgres!.transaction(async () => {
        await publisher.publish(channel, 'committed');
        await new Promise((resolve) => setTimeout(resolve, 50));

        expect(listener).not.toHaveBeenCalled();
      });
      await waitFor(() =>
        expect(listener).toHaveBeenCalledExactlyOnceWith('committed'),
      );

      const rollback = new Error('rollback');

      await expect(
        postgres!.transaction(async () => {
          await publisher.publish(channel, 'rolled back');
          throw rollback;
        }),
      ).rejects.toThrow(rollback);

      await publisher.publish(channel, 'after rollback');
      await waitFor(() => {
        expect(listener.mock.calls.map(([message]) => message)).toEqual([
          'committed',
          'after rollback',
        ]);
      });
    },
  );
});

const createMockStream = () => {
  const response = Object.assign(new EventEmitter(), {
    writableEnded: false,
    destroyed: false,
    writeHead: vi.fn(),
    write: vi.fn(() => true),
    end: vi.fn(() => {
      response.writableEnded = true;
      response.emit('finish');
    }),
  });
  const request = Object.assign(new EventEmitter(), {
    socket: new EventEmitter(),
  });
  return { request, response };
};

test('memory backend instances have isolated channels', async () => {
  const first = new MemoryEventStreamBackend();
  const second = new MemoryEventStreamBackend();
  const subscriber = await first.createSubscriber();
  const listener = vi.fn();
  await subscriber.subscribe(['one'], listener);

  expect(await second.publish('one', 'isolated')).toBe(0);
  expect(listener).not.toHaveBeenCalled();
  expect(await first.publish('one', 'shared')).toBe(1);
  expect(listener).toHaveBeenCalledExactlyOnceWith('shared');

  subscriber.close();
});

test('memory subscribers can be closed repeatedly, including before subscribing', async () => {
  const backend = new MemoryEventStreamBackend();
  const subscriber = await backend.createSubscriber();
  subscriber.close();
  subscriber.close();

  await expect(subscriber.subscribe(['one'], vi.fn())).rejects.toThrow(
    'Subscriber is closed',
  );
  expect(await backend.publish('one', 'ignored')).toBe(0);
});

test('the memory backend looks up the channel once with ten subscribers', async () => {
  const backend = new MemoryEventStreamBackend();
  const channel = randomUUID();

  for (let i = 0; i < 10; i++) {
    const subscriber = await backend.createSubscriber();
    await subscriber.subscribe([i === 0 ? channel : String(i)], () => {});
  }

  const get = vi.spyOn(Map.prototype, 'get');
  const sent = backend.publish(channel, 'hello');
  const lookups = get.mock.calls.filter(([key]) => key === channel).length;
  get.mockRestore();

  expect(await sent).toBe(1);
  expect(lookups).toBe(1);

  await backend.close();
});

test('a failed first memory subscription waits for a successful retry', async () => {
  const backend = new MemoryEventStreamBackend();
  const subscriber = await backend.createSubscriber();
  const channels = ['one', 'two'];
  const failure = new Error('could not read the second channel');
  Object.defineProperty(channels, 1, {
    get() {
      throw failure;
    },
  });

  await expect(subscriber.subscribe(channels, vi.fn())).rejects.toBe(failure);
  expect(await backend.publish('one', 'ignored')).toBe(0);

  await subscriber.subscribe(['two'], vi.fn());

  expect(await backend.publish('one', 'after retry')).toBe(1);

  subscriber.close();

  await expect(subscriber.subscribe(channels, vi.fn())).rejects.toThrow(
    'Subscriber is closed',
  );

  await backend.close();
});

test('the memory backend checks listeners when each subscriber gets its turn', async () => {
  const backend = new MemoryEventStreamBackend();
  const first = await backend.createSubscriber();
  const second = await backend.createSubscriber();
  const addedToFirst = vi.fn();
  const addedToSecond = vi.fn();

  await first.subscribe(['shared'], () => {
    void first.subscribe(['shared'], addedToFirst);
    void second.subscribe(['shared'], addedToSecond);
  });
  await second.subscribe(['other'], vi.fn());

  expect(await backend.publish('shared', 'one')).toBe(2);
  expect(addedToFirst).not.toHaveBeenCalled();
  expect(addedToSecond).toHaveBeenCalledExactlyOnceWith('one');

  await backend.publish('shared', 'two');

  expect(addedToFirst).toHaveBeenCalledExactlyOnceWith('two');

  await backend.close();
});

test('memory delivery follows the first subscription, even when a channel is added later', async () => {
  const backend = new MemoryEventStreamBackend();
  const newcomer = await backend.createSubscriber();
  const first = await backend.createSubscriber();
  const middle = await backend.createSubscriber();
  const last = await backend.createSubscriber();
  const other = await backend.createSubscriber();
  const calls: string[] = [];
  const record = (name: string) => (message: string) => {
    calls.push(`${name} ${message}`);
  };
  let nested: Promise<number> | undefined;

  await first.subscribe(['one'], (message) => {
    calls.push(`first ${message}`);
    if (message === 'outer') {
      void middle.subscribe(['one'], record('middle'));
      void newcomer.subscribe(['one'], record('new'));
      nested = backend.publish('one', 'inner');
    }
  });
  await middle.subscribe([], vi.fn());
  await last.subscribe(['one'], record('last'));
  await other.subscribe(['two'], record('other'));

  expect(await backend.publish('one', 'outer')).toBe(3);
  expect(await nested).toBe(4);
  expect(calls).toEqual([
    'first outer',
    'first inner',
    'middle inner',
    'last inner',
    'new inner',
    'middle outer',
    'last outer',
  ]);

  await backend.close();
});

test('a first subscription during memory delivery waits for the next message', async () => {
  const backend = new MemoryEventStreamBackend();
  const first = await backend.createSubscriber();
  const next = await backend.createSubscriber();
  const listener = vi.fn();

  await first.subscribe(['one'], () => {
    void next.subscribe(['one'], listener);
  });

  expect(await backend.publish('one', 'before')).toBe(1);
  expect(await backend.publish('one', 'after')).toBe(2);
  expect(listener).toHaveBeenCalledExactlyOnceWith('after');

  await backend.close();
});

test('memory delivery can continue after the only subscriber on a channel closes', async () => {
  const backend = new MemoryEventStreamBackend();
  const first = await backend.createSubscriber();
  const second = await backend.createSubscriber();
  const listener = vi.fn();

  await first.subscribe(['one'], () => {
    first.close();
    void second.subscribe(['one'], listener);
  });
  await second.subscribe(['other'], vi.fn());

  expect(await backend.publish('one', 'message')).toBe(2);
  expect(listener).toHaveBeenCalledExactlyOnceWith('message');

  await backend.close();
});

test('a throwing memory listener stops only the current publish', async () => {
  const backend = new MemoryEventStreamBackend();
  const subscriber = await backend.createSubscriber();
  const error = new Error('delivery failed');
  const listener = vi.fn();

  await subscriber.subscribe(['one'], (message) => {
    if (message === 'first') {
      throw error;
    }
  });
  await subscriber.subscribe(['one'], listener);

  await expect(backend.publish('one', 'first')).rejects.toBe(error);

  await backend.publish('one', 'second');

  expect(listener).toHaveBeenCalledExactlyOnceWith('second');

  await backend.close();
});

test('a memory subscriber that a listener closes gets no more messages', async () => {
  const backend = new MemoryEventStreamBackend();
  const first = await backend.createSubscriber();
  const second = await backend.createSubscriber();
  const third = await backend.createSubscriber();
  const secondListener = vi.fn();
  const thirdListener = vi.fn();
  const afterClose = vi.fn();
  await first.subscribe(['shared'], () => second.close());
  await second.subscribe(['shared'], secondListener);
  await third.subscribe(['shared'], thirdListener);
  await third.subscribe(['shared'], () => third.close());
  await third.subscribe(['shared'], afterClose);

  // The second one was closed before its turn, so it does not count.
  expect(await backend.publish('shared', 'once')).toBe(2);
  expect(secondListener).not.toHaveBeenCalled();
  expect(thirdListener).toHaveBeenCalledExactlyOnceWith('once');
  expect(afterClose).not.toHaveBeenCalled();
  expect(await backend.publish('shared', 'twice')).toBe(1);
});

const createFakeRedis = () => {
  const connections: (EventEmitter & {
    connect: Mock;
    subscribe: Mock;
    unsubscribe: Mock;
    close: Mock;
    destroy: Mock;
  })[] = [];
  const redis = {
    publish: vi.fn().mockResolvedValue(1),
    duplicate: vi.fn(() => {
      const connection = Object.assign(new EventEmitter(), {
        connect: vi.fn().mockResolvedValue(undefined),
        subscribe: vi.fn().mockResolvedValue(undefined),
        unsubscribe: vi.fn().mockResolvedValue(undefined),
        close: vi.fn().mockResolvedValue(undefined),
        destroy: vi.fn(),
      });
      connections.push(connection);
      return connection;
    }),
  };
  const backend = new RedisEventStreamBackend(redis as unknown as RedisClient);
  return { redis, backend, connections };
};

const deliver = (
  connection: { subscribe: Mock },
  channel: string,
  message: string,
) => {
  const [, onMessage] = connection.subscribe.mock.calls.find(
    ([wireChannel]) => wireChannel === channel,
  )!;
  onMessage(message, channel);
};

test('Redis backend keeps the wire channel prefix and shares SUBSCRIBE between subscribers', async () => {
  const { getLogger } = await import('../logger.js');
  const logError = vi.spyOn(getLogger(), 'error').mockImplementation(() => {});
  const { redis, backend, connections } = createFakeRedis();
  const stream = createEventStream(backend, { schema: type({ type: "'A'" }) });

  expect(await stream.publish('one', { type: 'A' })).toBe(1);

  const one = `${config.REDIS_KEY_PREFIX}events:one`;
  const two = `${config.REDIS_KEY_PREFIX}events:two`;

  expect(redis.publish).toHaveBeenCalledExactlyOnceWith(one, '{"type":"A"}');

  const first = await backend.createSubscriber();
  const second = await backend.createSubscriber();
  const [connection] = connections;
  const listener = vi.fn();
  const otherListener = vi.fn();
  await Promise.all([
    first.subscribe(['one', 'two', 'one'], listener),
    second.subscribe(['one'], listener),
    second.subscribe(['one'], otherListener),
  ]);

  expect(redis.duplicate).toHaveBeenCalledOnce();
  expect(connection.connect).toHaveBeenCalledOnce();
  expect(connection.subscribe.mock.calls.map(([channel]) => channel)).toEqual([
    one,
    two,
  ]);

  deliver(connection, one, 'first');
  deliver(connection, two, 'second');
  // A message for a channel without subscribers is ignored.
  connection.subscribe.mock.calls[0][1]('ignored', 'unknown');

  expect(listener.mock.calls.map(([message]) => message)).toEqual([
    'first',
    'first',
    'second',
  ]);
  expect(otherListener).toHaveBeenCalledExactlyOnceWith('first');

  const unsubscribeError = new Error('unsubscribe failed');
  connection.unsubscribe.mockRejectedValueOnce(unsubscribeError);
  first.close();
  first.close();

  expect(connection.unsubscribe).toHaveBeenCalledExactlyOnceWith(
    two,
    connection.subscribe.mock.calls[0][1],
  );

  await waitFor(() => expect(logError).toHaveBeenCalledWith(unsubscribeError));

  expect(connection.close).not.toHaveBeenCalled();

  const closeError = new Error('close failed');
  connection.close.mockRejectedValueOnce(closeError);
  second.close();

  expect(connection.unsubscribe).toHaveBeenCalledOnce();
  expect(connection.close).toHaveBeenCalledOnce();

  await waitFor(() => expect(logError).toHaveBeenCalledWith(closeError));

  await backend.createSubscriber();

  expect(redis.duplicate).toHaveBeenCalledTimes(2);

  logError.mockRestore();
});

test('Redis checks listeners when each subscriber gets its turn', async () => {
  const { backend, connections } = createFakeRedis();
  const first = await backend.createSubscriber();
  const second = await backend.createSubscriber();
  const third = await backend.createSubscriber();
  const addedToFirst = vi.fn();
  const addedToSecond = vi.fn();
  const addedToThird = vi.fn();
  const pending: Promise<void>[] = [];

  await first.subscribe(['shared'], (message) => {
    if (message === 'one') {
      pending.push(
        first.subscribe(['shared'], addedToFirst),
        second.subscribe(['shared'], addedToSecond),
        third.subscribe(['shared'], addedToThird),
      );
    }
  });
  await second.subscribe(['shared'], vi.fn());
  const channel = `${config.REDIS_KEY_PREFIX}events:shared`;

  deliver(connections[0], channel, 'one');
  await Promise.all(pending);
  deliver(connections[0], channel, 'two');

  expect(addedToFirst).toHaveBeenCalledExactlyOnceWith('two');
  expect(addedToSecond.mock.calls).toEqual([['one'], ['two']]);
  expect(addedToThird).toHaveBeenCalledExactlyOnceWith('two');

  await backend.close();
});

test('Redis delivers a message without iterating a copy of the listeners', async () => {
  const { backend, connections } = createFakeRedis();
  const subscriber = await backend.createSubscriber();
  const listener = vi.fn();
  await subscriber.subscribe(['one'], listener);
  const iterate = Array.prototype[Symbol.iterator];
  let copied = false;

  // A Vitest spy would itself iterate arrays.
  Array.prototype[Symbol.iterator] = function () {
    copied ||= this[0] === listener;
    return iterate.call(this);
  };
  try {
    deliver(connections[0], `${config.REDIS_KEY_PREFIX}events:one`, 'hello');
  } finally {
    Array.prototype[Symbol.iterator] = iterate;
  }

  expect(listener).toHaveBeenCalledExactlyOnceWith('hello');
  expect(copied).toBe(false);

  await backend.close();
});

test('a Redis subscriber that a listener closes gets no more messages', async () => {
  const { backend, connections } = createFakeRedis();
  const first = await backend.createSubscriber();
  const second = await backend.createSubscriber();
  const third = await backend.createSubscriber();
  const secondListener = vi.fn();
  const thirdListener = vi.fn();
  const afterClose = vi.fn();
  await first.subscribe(['shared'], () => second.close());
  await second.subscribe(['shared'], secondListener);
  await third.subscribe(['shared'], thirdListener);
  await third.subscribe(['shared'], () => third.close());
  await third.subscribe(['shared'], afterClose);
  const [connection] = connections;

  deliver(connection, `${config.REDIS_KEY_PREFIX}events:shared`, 'once');

  expect(secondListener).not.toHaveBeenCalled();
  expect(thirdListener).toHaveBeenCalledExactlyOnceWith('once');
  expect(afterClose).not.toHaveBeenCalled();

  first.close();

  expect(connection.close).toHaveBeenCalledOnce();
});

test('Redis subscriber handles closing during and after subscribe', async () => {
  const { backend, connections } = createFakeRedis();
  outOfModel(backend, 'the fake answers UNSUBSCRIBE before SUBSCRIBE');
  const subscriber = await backend.createSubscriber();
  const other = await backend.createSubscriber();
  const [connection] = connections;
  const finishSubscribe = Promise.withResolvers<void>();
  connection.subscribe.mockReturnValueOnce(finishSubscribe.promise);
  const subscribing = subscriber.subscribe(['one'], vi.fn());
  subscriber.close();
  finishSubscribe.resolve();

  await expect(subscribing).rejects.toThrow('Subscriber is closed');
  await expect(subscriber.subscribe(['one'], vi.fn())).rejects.toThrow(
    'Subscriber is closed',
  );

  other.close();

  expect(connection.close).toHaveBeenCalledOnce();
});

test('a failed Redis SUBSCRIBE closes only the waiting subscribers and is retried', async () => {
  const { backend, connections } = createFakeRedis();
  const first = await backend.createSubscriber();
  const second = await backend.createSubscriber();
  const keep = await backend.createSubscriber();
  const [connection] = connections;
  const subscribeError = new Error('NOPERM');
  const failSubscribe = Promise.withResolvers<void>();
  connection.subscribe.mockReturnValueOnce(failSubscribe.promise);

  const firstSubscribing = first.subscribe(['one'], vi.fn());
  const secondSubscribing = second.subscribe(['one'], vi.fn());
  const closedSubscribing = keep.subscribe(['one'], vi.fn());
  keep.close();
  failSubscribe.reject(subscribeError);

  await expect(firstSubscribing).rejects.toThrow(subscribeError);
  await expect(secondSubscribing).rejects.toThrow(subscribeError);
  await expect(closedSubscribing).rejects.toThrow('Subscriber is closed');

  const retry = await backend.createSubscriber();
  await retry.subscribe(['one'], vi.fn());

  expect(connection.subscribe).toHaveBeenCalledTimes(1);
  expect(connections).toHaveLength(2);
  expect(connections[1].subscribe).toHaveBeenCalledOnce();

  retry.close();
});

test('Redis connection errors are logged, close all subscribers and reconnect on demand', async () => {
  const { getLogger } = await import('../logger.js');
  const logError = vi.spyOn(getLogger(), 'error').mockImplementation(() => {});
  const { backend, connections } = createFakeRedis();
  const onError = vi.fn();
  const first = await backend.createSubscriber({ onError });
  const second = await backend.createSubscriber({ onError });
  const [connection] = connections;
  await first.subscribe(['one'], vi.fn());
  const finishSubscribe = Promise.withResolvers<void>();
  connection.subscribe.mockReturnValueOnce(finishSubscribe.promise);
  const subscribing = second.subscribe(['two'], vi.fn());
  connection.destroy.mockImplementationOnce(() => {
    throw new Error('already closed');
  });

  const error = new Error('connection lost');
  connection.emit('error', error);
  connection.emit('error', new Error('reconnect failed'));

  expect(logError).toHaveBeenCalledExactlyOnceWith(error);
  expect(onError.mock.calls).toEqual([[error], [error]]);
  expect(connection.destroy).toHaveBeenCalledOnce();
  expect(connection.close).not.toHaveBeenCalled();

  finishSubscribe.reject(new Error('destroyed'));

  await expect(subscribing).rejects.toThrow(error);
  await expect(first.subscribe(['one'], vi.fn())).rejects.toThrow(error);

  first.close();

  expect(connection.unsubscribe).not.toHaveBeenCalled();

  const next = await backend.createSubscriber();

  expect(connections).toHaveLength(2);

  next.close();
  logError.mockRestore();
});

test('Redis backend connects again after a failed connection', async () => {
  const { getLogger } = await import('../logger.js');
  const logError = vi.spyOn(getLogger(), 'error').mockImplementation(() => {});
  const { redis, backend } = createFakeRedis();
  const connectError = new Error('connect failed');
  const failing = Object.assign(new EventEmitter(), {
    connect: vi.fn(async () => {
      await Promise.resolve();
      failing.emit('error', connectError);
      throw new Error('destroyed');
    }),
    destroy: vi.fn(),
  });
  const rejecting = Object.assign(new EventEmitter(), {
    connect: vi.fn().mockRejectedValue(new Error('bad url')),
    destroy: vi.fn(),
  });
  redis.duplicate
    .mockReturnValueOnce(failing as any)
    .mockReturnValueOnce(rejecting as any);
  const onError = vi.fn();

  await expect(backend.createSubscriber({ onError })).rejects.toThrow(
    connectError,
  );
  expect(onError).toHaveBeenCalledExactlyOnceWith(connectError);
  expect(failing.destroy).toHaveBeenCalledOnce();
  await expect(backend.createSubscriber()).rejects.toThrow('bad url');
  expect(rejecting.destroy).toHaveBeenCalledOnce();

  const subscriber = await backend.createSubscriber();

  expect(redis.duplicate).toHaveBeenCalledTimes(3);

  subscriber.close();
  logError.mockRestore();
});

test('event stream ends when the backend loses the subscription', async () => {
  const onErrors: ((error: Error) => void)[] = [];
  const backend: EventStreamBackend = {
    publish: vi.fn(),
    createSubscriber: async ({ onError } = {}) => {
      onErrors.push(onError!);
      return { subscribe: vi.fn(), close: vi.fn() };
    },
  };
  const stream = createEventStream(backend, { schema: type({ type: "'A'" }) });
  const sse = stream.sse({ channels: () => ['one'] });
  const error = new Error('connection lost');

  // Before the headers are written, the backend rejects subscribe() instead.
  const early = createMockStream();
  const channels = Promise.withResolvers<string[]>();
  const handling = stream.sse({ channels: () => channels.promise })(
    early.request as any,
    early.response as any,
    vi.fn(),
  );
  await waitFor(() => expect(onErrors).toHaveLength(1));
  onErrors[0](error);

  expect(early.response.end).not.toHaveBeenCalled();

  channels.resolve(['one']);
  await handling;

  const { request, response } = createMockStream();
  await sse(request as any, response as any, vi.fn());
  onErrors[1](error);

  expect(response.end).toHaveBeenCalledOnce();
  expect(response.listenerCount('close')).toBe(0);

  const disconnected = createMockStream();
  await sse(disconnected.request as any, disconnected.response as any, vi.fn());
  disconnected.response.destroyed = true;
  onErrors[2](error);

  expect(disconnected.response.end).not.toHaveBeenCalled();

  await stream.close();
});

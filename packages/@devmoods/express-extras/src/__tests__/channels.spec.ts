import { EventEmitter } from 'node:events';

import { type } from 'arktype';
import express from 'express';

import {
  createEventStream,
  MemoryEventStreamBackend,
  PostgresEventStreamBackend,
  RedisEventStreamBackend,
} from '../channels.js';
import { createRedis } from '../redis.js';
import { delay } from '../utils.js';
import { createTestClient, type TestClient } from '../vitest/index.js';

test('createEventStream client close', async () => {
  const redis = createRedis();
  await redis.connect();

  const schema = type({
    type: "'A'",
  }).or(
    type({
      type: "'B'",
    }),
  );

  const backend = new RedisEventStreamBackend(redis);

  const eventStream = createEventStream(backend, { schema });
  // @ts-expect-error C is not a valid event
  await eventStream.publish('test', { type: 'C' });

  const app = express();
  app.use('/', eventStream.sse({ channels: () => ['test'] }));

  const client = await createTestClient(app);
  const responsePromise = startTestStream(client, 1000);

  await delay(100);
  await eventStream.publish('test', { type: 'A' });

  const response = await responsePromise;

  expect(response).toMatchInlineSnapshot(`
    "retry: 10000
    event: data
    data: {"type":"A"}

    "
  `);

  await client.close();
  await eventStream.close();
  await redis.close();
});

test('createEventStream memory backend', async () => {
  const schema = type({
    type: "'A'",
  }).or(
    type({
      type: "'B'",
    }),
  );

  const backend = new MemoryEventStreamBackend();

  const eventStream = createEventStream(backend, { schema });
  // @ts-expect-error C is not a valid event
  await eventStream.publish('test', { type: 'C' });

  const app = express();
  app.use('/', eventStream.sse({ channels: () => ['test'] }));

  const client = await createTestClient(app);
  const responsePromise = startTestStream(client, 1000);

  await delay(100);
  await eventStream.publish('test', { type: 'A' });

  const response = await responsePromise;

  expect(response).toMatchInlineSnapshot(`
    "retry: 10000
    event: data
    data: {"type":"A"}

    "
  `);

  await client.close();
  await eventStream.close();
});

test('createEventStream server close', async () => {
  const redis = createRedis();
  await redis.connect();

  const schema = type({
    type: "'A'",
  }).or(
    type({
      type: "'B'",
    }),
  );
  const backend = new RedisEventStreamBackend(redis);

  const eventStream = createEventStream(backend, { schema });
  // @ts-expect-error C is not a valid event
  await eventStream.publish('test', { type: 'C' });

  const app = express();
  app.use(
    '/',
    eventStream.sse({
      channels: () => ['test'],
      getIdFromMessage: () => '1',
    }),
  );

  const client = await createTestClient(app);
  const responsePromise = startTestStream(client, 1000);

  vi.spyOn(console, 'error').mockImplementation(() => {});
  await delay(100);
  await eventStream.publish('test', { type: 'A' });
  await delay(100);
  await eventStream.close();

  const response = await responsePromise;

  expect(response).toMatchInlineSnapshot(`
    "retry: 10000
    id: 1
    event: data
    data: {"type":"A"}

    event: close
    data: shutdown

    "
  `);

  await client.close();
  await redis.close();
});

test('createEventStream heartbeat', async () => {
  const redis = createRedis();
  await redis.connect();

  const schema = type({
    type: "'A'",
  }).or(
    type({
      type: "'B'",
    }),
  );

  const backend = new RedisEventStreamBackend(redis);

  const eventStream = createEventStream(backend, {
    schema,
    heartbeatInterval: 300,
  });

  const app = express();
  app.use('/', eventStream.sse({ channels: () => ['test'] }));

  const client = await createTestClient(app);

  const responsePromise = startTestStream(client, 1000);

  // Publish an event after starting the connection
  await new Promise((resolve) => setTimeout(resolve, 100));
  await eventStream.publish('test', { type: 'A' });

  const response = await responsePromise;

  expect(response).toMatchInlineSnapshot(`
    "retry: 10000
    event: data
    data: {"type":"A"}

    event: heartbeat
    data: ping

    event: heartbeat
    data: ping

    event: heartbeat
    data: ping

    "
  `);

  await client.close();
  await eventStream.close();
  await redis.close();
});

test('PostgresEventStreamBackend shares listener connection and fans out', async () => {
  const {
    client,
    clientQuery,
    connect,
    postgres,
    release: clientRelease,
  } = createMockPostgres();
  const backend = new PostgresEventStreamBackend(postgres as any);

  const subscriberA = await backend.createSubscriber();
  const subscriberB = await backend.createSubscriber();

  const listenerA = vi.fn();
  const listenerB = vi.fn();

  await subscriberA.subscribe(['events:test'], listenerA);
  await subscriberB.subscribe(['events:test'], listenerB);

  expect(connect).toHaveBeenCalledTimes(1);

  const listenStatement = clientQuery.mock.calls.find((call) =>
    String(call[0]).startsWith('LISTEN '),
  )?.[0] as string;
  const pgChannel = listenStatement.replace('LISTEN ', '').replaceAll('"', '');

  client.emit('notification', {
    channel: pgChannel,
    payload: '{"ok":true}',
  });

  expect(listenerA).toHaveBeenCalledWith('{"ok":true}');
  expect(listenerB).toHaveBeenCalledWith('{"ok":true}');

  await subscriberA.close();
  await subscriberB.close();

  expect(clientRelease).toHaveBeenCalledTimes(1);
});

test('PostgresEventStreamBackend reconnects and resubscribes', async () => {
  vi.useFakeTimers();
  try {
    const firstClient = createMockPostgresClient();
    const secondClient = createMockPostgresClient();
    const connect = vi
      .fn<() => Promise<any>>()
      .mockResolvedValueOnce(firstClient.client)
      .mockResolvedValueOnce(secondClient.client);

    const postgres = {
      query: vi.fn(),
      getCurrentPool: () => ({ connect }),
    };

    const backend = new PostgresEventStreamBackend(postgres as any);
    const subscriber = await backend.createSubscriber();
    const listener = vi.fn();

    await subscriber.subscribe(['events:test'], listener);
    const listenStatement = firstClient.query.mock.calls.find((call) =>
      String(call[0]).startsWith('LISTEN '),
    )?.[0] as string;
    const pgChannel = listenStatement.replace('LISTEN ', '').replaceAll('"', '');

    firstClient.client.emit('error', new Error('connection lost'));
    await vi.advanceTimersByTimeAsync(300);

    expect(connect).toHaveBeenCalledTimes(2);
    expect(
      secondClient.query.mock.calls.some((call) =>
        String(call[0]).startsWith('LISTEN '),
      ),
    ).toBe(true);

    secondClient.client.emit('notification', {
      channel: pgChannel,
      payload: '{"ok":"after-reconnect"}',
    });

    expect(listener).toHaveBeenCalledWith('{"ok":"after-reconnect"}');

    await subscriber.close();
  } finally {
    vi.useRealTimers();
  }
});

test('PostgresEventStreamBackend validates notify payload size', async () => {
  const { postgres } = createMockPostgres();
  const backend = new PostgresEventStreamBackend(postgres as any);

  await expect(backend.publish('events:test', 'x'.repeat(8000))).rejects.toThrow(
    /payload too large/i,
  );
});

const createMockPostgres = () => {
  const { client, query, release } = createMockPostgresClient();
  const connect = vi.fn(async () => client);

  return {
    client,
    clientQuery: query,
    connect,
    postgres: {
      query: vi.fn(async () => ({ rows: [], rowCount: 1 })),
      getCurrentPool: () => ({ connect }),
    },
    release,
  };
};

const createMockPostgresClient = () => {
  const emitter = new EventEmitter();
  const query = vi.fn(async () => ({ rows: [], rowCount: 0 }));
  const release = vi.fn();

  const client = {
    query,
    release,
    on: emitter.on.bind(emitter),
    emit: emitter.emit.bind(emitter),
    removeListener: emitter.removeListener.bind(emitter),
  };

  return { client, query, release };
};

const startTestStream = async (client: TestClient, timeout: number) => {
  // Use native fetch with AbortController
  const abortController = new AbortController();
  let responseText = '';

  const responsePromise = client
    .fetch('/', {
      signal: abortController.signal,
      json: false,
    })
    .then(async (response) => {
      if (!response.body) {
        return '';
      }

      const reader = response.body.getReader();
      let result = '';

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }

          const chunk = new TextDecoder().decode(value);
          result += chunk;
          responseText = result;
        }
      } catch {
        // Expected when aborted
      }

      return result;
    })
    .catch(() => responseText);

  // Let it run for 1 second, then abort
  setTimeout(() => {
    abortController.abort();
  }, timeout);

  return responsePromise;
};

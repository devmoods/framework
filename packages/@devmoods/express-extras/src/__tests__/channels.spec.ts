import { EventEmitter } from 'node:events';

import { type } from 'arktype';
import express from 'express';

import {
  createEventStream,
  type EventStreamBackend,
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

test.each([
  ['channel resolution', new Error('channels failed')],
  ['subscription', new Error('subscribe failed')],
])('createEventStream cleans up after failed %s', async (failure, error) => {
  vi.useFakeTimers();
  const close = vi.fn();
  const backend: EventStreamBackend = {
    publish: vi.fn(),
    createSubscriber: async () => ({
      subscribe: async () => {
        if (failure === 'subscription') {
          throw error;
        }
      },
      close,
    }),
  };
  const eventStream = createEventStream(backend, {
    schema: type({ type: "'A'" }),
  });
  const handler = eventStream.sse({
    channels: () => {
      if (failure === 'channel resolution') {
        throw error;
      }
      return ['test'];
    },
  });
  const { request, response } = createMockStream();
  const next = vi.fn();

  try {
    await handler(request as any, response as any, next);

    expect(next).toHaveBeenCalledWith(error);
    expect(close).toHaveBeenCalledOnce();
    expectStreamListenersRemoved(request, response);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

test('createEventStream closes a subscriber created after client abort', async () => {
  vi.useFakeTimers();
  let finishCreateSubscriber: (() => void) | undefined;
  const close = vi.fn();
  const subscribe = vi.fn();
  const backend: EventStreamBackend = {
    publish: vi.fn(),
    createSubscriber: () =>
      new Promise((resolve) => {
        finishCreateSubscriber = () => resolve({ subscribe, close });
      }),
  };
  const eventStream = createEventStream(backend, {
    schema: type({ type: "'A'" }),
  });
  const handler = eventStream.sse({ channels: () => ['test'] });
  const { request, response } = createMockStream();
  const next = vi.fn();

  try {
    const handling = handler(request as any, response as any, next);
    request.emit('aborted');
    finishCreateSubscriber!();
    await handling;

    expect(close).toHaveBeenCalledOnce();
    expect(subscribe).not.toHaveBeenCalled();
    expect(response.writeHead).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
    expectStreamListenersRemoved(request, response);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

test('createEventStream cleans up when client aborts during channel resolution', async () => {
  vi.useFakeTimers();
  let finishChannels: (() => void) | undefined;
  const close = vi.fn();
  const subscribe = vi.fn();
  const backend: EventStreamBackend = {
    publish: vi.fn(),
    createSubscriber: async () => ({ subscribe, close }),
  };
  const eventStream = createEventStream(backend, {
    schema: type({ type: "'A'" }),
  });
  const handler = eventStream.sse({
    channels: () =>
      new Promise((resolve) => {
        finishChannels = () => resolve(['test']);
      }),
  });
  const { request, response } = createMockStream();
  const next = vi.fn();

  try {
    const handling = handler(request as any, response as any, next);
    await vi.waitFor(() => expect(finishChannels).toBeTypeOf('function'));
    request.emit('aborted');
    finishChannels!();
    await handling;

    expect(close).toHaveBeenCalledOnce();
    expect(subscribe).not.toHaveBeenCalled();
    expect(response.writeHead).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
    expectStreamListenersRemoved(request, response);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

test('createEventStream cleans up when client aborts during subscribe', async () => {
  vi.useFakeTimers();
  let finishSubscribe: (() => void) | undefined;
  const close = vi.fn();
  const subscribe = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        finishSubscribe = resolve;
      }),
  );
  const backend: EventStreamBackend = {
    publish: vi.fn(),
    createSubscriber: async () => ({ subscribe, close }),
  };
  const eventStream = createEventStream(backend, {
    schema: type({ type: "'A'" }),
  });
  const handler = eventStream.sse({ channels: () => ['test'] });
  const { request, response } = createMockStream();
  const next = vi.fn();

  try {
    const handling = handler(request as any, response as any, next);
    await vi.waitFor(() => expect(subscribe).toHaveBeenCalledOnce());
    request.emit('aborted');
    finishSubscribe!();
    await handling;

    expect(close).toHaveBeenCalledOnce();
    expect(response.writeHead).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
    expectStreamListenersRemoved(request, response);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

test('createEventStream drops complete events during backpressure', async () => {
  let listener: (message: string) => void = () => {};
  const backend: EventStreamBackend = {
    publish: async (_channel, message) => {
      listener(message);
      return 1;
    },
    createSubscriber: async () => ({
      subscribe: async (_channels, messageListener) => {
        listener = messageListener;
      },
      close: vi.fn(),
    }),
  };
  const schema = type({ id: 'number', type: "'A'" });
  const eventStream = createEventStream(backend, { schema });
  const handler = eventStream.sse({ channels: () => ['test'] });

  let backpressured = true;
  const chunks: string[] = [];
  const response = Object.assign(new EventEmitter(), {
    writableEnded: false,
    writeHead: vi.fn(),
    write: vi.fn((chunk: string) => {
      chunks.push(chunk);
      return !backpressured;
    }),
    end: vi.fn(),
  });
  const request = Object.assign(new EventEmitter(), {
    socket: new EventEmitter(),
  });

  await handler(request as any, response as any, vi.fn());
  for (let id = 0; id < 1002; id++) {
    await eventStream.publish('test', { id, type: 'A' });
  }

  backpressured = false;
  response.emit('drain');
  await eventStream.close();

  const events = chunks
    .join('')
    .split('\n\n')
    .filter((event) => event.includes('event: data'))
    .map((event) =>
      Object.fromEntries(
        event.split('\n').map((line) => line.split(/: (.*)/s).slice(0, 2)),
      ),
    );

  expect(events).toHaveLength(1000);
  expect(events.map((event) => Number(event.id))).toEqual(
    Array.from({ length: 1000 }, (_, index) => index + 2),
  );
  for (const event of events) {
    expect(event.event).toBe('data');
    expect(JSON.parse(event.data).id).toBe(Number(event.id));
  }
});

const createMockStream = () => {
  const response = Object.assign(new EventEmitter(), {
    writableEnded: false,
    writeHead: vi.fn(),
    write: vi.fn(() => true),
    end: vi.fn(),
  });
  const request = Object.assign(new EventEmitter(), {
    socket: new EventEmitter(),
  });
  return { request, response };
};

const expectStreamListenersRemoved = (
  request: EventEmitter & { socket: EventEmitter },
  response: EventEmitter,
) => {
  expect(response.listenerCount('close')).toBe(0);
  expect(response.listenerCount('finish')).toBe(0);
  expect(request.listenerCount('aborted')).toBe(0);
  expect(request.socket.listenerCount('error')).toBe(0);
};

const startTestStream = async (client: TestClient, timeout: number) => {
  const response = await client.fetch('/', { json: false });

  /* v8 ignore next 3 -- @preserve */
  if (!response.body) {
    return '';
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let result = '';

  const cancelTimer = setTimeout(() => {
    reader.cancel().catch(() => {});
  }, timeout);

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      result += decoder.decode(value);
    }
  } catch {
    // Expected when the reader is cancelled.
  } finally {
    clearTimeout(cancelTimer);
  }

  return result;
};

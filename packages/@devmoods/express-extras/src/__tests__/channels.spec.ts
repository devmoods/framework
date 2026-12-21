import { EventEmitter } from 'node:events';

import { ValidationError } from '@devmoods/fetch';
import { type StandardSchemaV1 } from '@standard-schema/spec';
import { type } from 'arktype';

import {
  createEventStream,
  type EventStreamBackend,
  MemoryEventStreamBackend,
  RedisEventStreamBackend,
} from '../channels.js';
import { getLogger } from '../logger.js';
import { createRedis } from '../redis.js';
import { createRouter } from '../router.js';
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

  await expect(
    // @ts-expect-error C is not a valid event
    eventStream.publish('test', { type: 'C' }),
  ).rejects.toThrow(ValidationError);

  const app = createRouter();
  const { withRequestContext } = await import('../context.js');
  app.use(withRequestContext());
  app.use('/', eventStream.sse({ channels: () => ['test'] }));

  const client = await createTestClient(app);
  const stream = await openTestStream(client);

  await eventStream.publish('test', { type: 'A' });
  await stream.waitFor('data: {"type":"A"}\n\n');

  const response = await stream.cancel();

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

  await expect(
    // @ts-expect-error C is not a valid event
    eventStream.publish('test', { type: 'C' }),
  ).rejects.toThrow(ValidationError);

  const app = createRouter();
  app.use(
    '/',
    eventStream.sse({
      channels: () => ['test'],
      getIdFromMessage: () => '1',
    }),
  );

  const client = await createTestClient(app);
  const stream = await openTestStream(client);

  vi.spyOn(console, 'error').mockImplementation(() => {});
  await eventStream.publish('test', { type: 'A' });
  await stream.waitFor('data: {"type":"A"}\n\n');
  await eventStream.close();

  const response = await stream.done;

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

  const app = createRouter();
  const { withRequestContext } = await import('../context.js');
  app.use(withRequestContext());
  app.use('/', eventStream.sse({ channels: () => ['test'] }));

  const client = await createTestClient(app);
  const stream = await openTestStream(client);

  await eventStream.publish('test', { type: 'A' });
  await stream.waitFor(
    `data: {"type":"A"}\n\n${'event: heartbeat\ndata: ping\n\n'.repeat(3)}`,
  );

  const response = await stream.cancel();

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

test('createEventStream skips the backend when the client left before the handler ran', async () => {
  const createSubscriber = vi.fn();
  const backend: EventStreamBackend = { publish: vi.fn(), createSubscriber };
  const eventStream = createEventStream(backend, {
    schema: type({ type: "'A'" }),
  });
  const handler = eventStream.sse({ channels: () => ['test'] });
  const { request, response } = createMockStream();
  // The 'close' event already fired, so only the state tells.
  Object.assign(request, { readableAborted: true });
  Object.assign(response, { destroyed: true });
  const next = vi.fn();

  await handler(request as any, response as any, next);

  expect(createSubscriber).not.toHaveBeenCalled();
  expect(response.writeHead).not.toHaveBeenCalled();
  expect(next).not.toHaveBeenCalled();

  expectStreamListenersRemoved(request, response);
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
  const backend = new MemoryEventStreamBackend();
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

test('createEventStream publish rejects messages outside the schema', async () => {
  const backend: EventStreamBackend = {
    publish: vi.fn(async () => 1),
    createSubscriber: vi.fn(),
  };
  const eventStream = createEventStream(backend, { schema: type('number') });

  await expect(
    // @ts-expect-error not a number
    eventStream.publish('test', { evil: '<img src=x onerror=alert(1)>' }),
  ).rejects.toThrow(ValidationError);
  expect(backend.publish).not.toHaveBeenCalled();

  await expect(eventStream.publish('test', 1)).resolves.toBe(1);
  expect(backend.publish).toHaveBeenCalledWith('test', '1');
});

test('createEventStream validates messages from the backend', async () => {
  const backend = new MemoryEventStreamBackend();
  const schema = type('number | boolean | string | null').pipe((value) =>
    typeof value === 'number' ? value * 2 : value,
  );
  const eventStream = createEventStream(backend, { schema });
  const handler = eventStream.sse({ channels: () => ['test'] });
  const { request, response } = createMockStream();
  const logger = getLogger();
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  const error = vi.spyOn(logger, 'error').mockImplementation(() => {});

  await handler(request as any, response as any, vi.fn());
  // Other publishers share the transport and bypass publish().
  for (const message of [
    '{"evil":"<img src=x onerror=alert(1)>"}',
    'not json',
    '0',
    'false',
    '""',
    'null',
    '21',
  ]) {
    await backend.publish('test', message);
  }
  await eventStream.close();

  await vi.waitFor(() => {
    expect(dataEvents(response)).toEqual(['0', 'false', '""', 'null', '42']);
  });

  expect(warn).toHaveBeenCalledExactlyOnceWith(
    'event stream dropped invalid message',
    { issues: expect.any(Array) },
  );
  expect(error).toHaveBeenCalledExactlyOnceWith(expect.any(SyntaxError));
});

test('createEventStream validates each message once for all streams', async () => {
  const backend = new MemoryEventStreamBackend();
  const validate = vi.fn(async (value: unknown) =>
    typeof value === 'number' ? { value } : { issues: [{ message: 'NaN' }] },
  );
  const schema: StandardSchemaV1<number, number> = {
    '~standard': { version: 1, vendor: 'test', validate },
  };
  const eventStream = createEventStream(backend, { schema });
  const streams = [1, 2, 3].map(() => createMockStream());
  const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});

  for (const [index, { request, response }] of streams.entries()) {
    // Two streams share the channel, one also listens to another.
    const channels = index === 2 ? ['test', 'other'] : ['test'];
    await eventStream.sse({ channels: () => channels })(
      request as any,
      response as any,
      vi.fn(),
    );
  }
  await backend.publish('test', '1');
  await backend.publish('test', '"bad"');
  await backend.publish('other', '2');
  // Same message again in a later fan-out: validated again.
  await backend.publish('test', '1');

  for (const [index, { response }] of streams.entries()) {
    await vi.waitFor(() => {
      expect(dataEvents(response)).toEqual(
        index === 2 ? ['1', '2', '1'] : ['1', '1'],
      );
    });
  }

  expect(validate.mock.calls).toEqual([[1], ['bad'], [2], [1]]);
  expect(warn).toHaveBeenCalledOnce();

  await eventStream.close();
});

test('createEventStream keeps message order with async schemas', async () => {
  const backend = new MemoryEventStreamBackend();
  const schema: StandardSchemaV1<number, number> = {
    '~standard': {
      version: 1,
      vendor: 'test',
      validate: async (value) => {
        await delay(value === 1 ? 50 : 0);
        return { value: value as number };
      },
    },
  };
  const eventStream = createEventStream(backend, { schema });
  const handler = eventStream.sse({ channels: () => ['test'] });
  const { request, response } = createMockStream();

  await handler(request as any, response as any, vi.fn());
  await eventStream.publish('test', 1);
  await eventStream.publish('test', 2);

  await vi.waitFor(() => {
    expect(dataEvents(response)).toEqual(['1', '2']);
  });
  await eventStream.close();
});

test('createEventStream keeps streaming after a schema throws', async () => {
  const backend = new MemoryEventStreamBackend();
  const failure = new Error('schema failed');
  const schema: StandardSchemaV1<number, number> = {
    '~standard': {
      version: 1,
      vendor: 'test',
      validate: (value) => {
        if (value === 1) {
          throw failure;
        }
        return { value: value as number };
      },
    },
  };
  const eventStream = createEventStream(backend, { schema });
  const handler = eventStream.sse({ channels: () => ['test'] });
  const { request, response } = createMockStream();
  const error = vi.spyOn(getLogger(), 'error').mockImplementation(() => {});

  await handler(request as any, response as any, vi.fn());
  await backend.publish('test', '1');
  await backend.publish('test', '2');

  await vi.waitFor(() => {
    expect(dataEvents(response)).toEqual(['2']);
  });

  expect(error).toHaveBeenCalledExactlyOnceWith(failure);

  await eventStream.close();
});

test('createEventStream buffers messages arriving during subscribe until headers are written and strips newlines from id', async () => {
  const order: string[] = [];
  const backend: EventStreamBackend = {
    publish: vi.fn(),
    createSubscriber: async () => ({
      subscribe: async (_channels, listener) => {
        // Message arrives while subscribe() is still running, before writeHead()
        listener(
          JSON.stringify({ id: '1\nevent: forged\ndata: evil', type: 'A' }),
        );
      },
      close: vi.fn(),
    }),
  };

  const eventStream = createEventStream(backend, {
    schema: type({ id: 'string', type: "'A'" }),
  });
  const handler = eventStream.sse({ channels: () => ['test'] });
  const { request, response } = createMockStream();
  response.writeHead.mockImplementation(() => {
    order.push('writeHead');
  });
  response.write.mockImplementation((chunk: string) => {
    order.push(chunk);
    return true;
  });

  await handler(request as any, response as any, vi.fn());
  await vi.waitFor(() => {
    expect(order).toEqual([
      'writeHead',
      'retry: 10000\n',
      'id: 1event: forgeddata: evil\nevent: data\ndata: {"id":"1\\nevent: forged\\ndata: evil","type":"A"}\n\n',
    ]);
  });

  // Cleanup still works if req.socket became null before close
  (request as any).socket = null;
  await eventStream.close();
});

test('createEventStream drops queued messages if client disconnects before ready', async () => {
  const finishSubscribe = Promise.withResolvers<void>();
  let deliver!: (msg: string) => void;
  const backend: EventStreamBackend = {
    publish: vi.fn(),
    createSubscriber: async () => ({
      subscribe: async (_channels, listener) => {
        deliver = listener;
        await finishSubscribe.promise;
      },
      close: vi.fn(),
    }),
  };
  const eventStream = createEventStream(backend, {
    schema: type({ type: "'A'" }),
  });
  const handler = eventStream.sse({ channels: () => ['test'] });
  const { request, response } = createMockStream();

  const handling = handler(request as any, response as any, vi.fn());
  await vi.waitFor(() => expect(deliver).toBeTypeOf('function'));
  deliver(JSON.stringify({ type: 'A' }));
  request.emit('aborted');
  finishSubscribe.resolve();
  await handling;
  await delay(10);

  expect(response.writeHead).not.toHaveBeenCalled();
  expect(response.write).not.toHaveBeenCalled();
});

const dataEvents = (response: { write: ReturnType<typeof vi.fn> }) =>
  response.write.mock.calls
    .map(([chunk]) => String(chunk))
    .filter((chunk) => chunk.startsWith('event: data'))
    .map((chunk) => chunk.match(/^data: (.*)$/m)![1]);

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

// Resolves once the response headers arrive. The handler subscribes before it
// writes them, so a message published after this is never missed.
const openTestStream = async (client: TestClient) => {
  const response = await client.fetch('/', { json: false });
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';

  const finished = (async () => {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        return text;
      }
      text += decoder.decode(value, { stream: true });
    }
  })();

  return {
    done: finished,
    waitFor: (expected: string) =>
      vi.waitFor(() => expect(text).toContain(expected), { timeout: 4000 }),
    cancel: async () => {
      await reader.cancel();
      return finished;
    },
  };
};

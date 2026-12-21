import { EventEmitter } from 'node:events';

import { type Postgres } from '@devmoods/postgres';

import { PostgresEventStreamBackend } from '../channels.js';
import { getLogger } from '../logger.js';

const createClient = () =>
  Object.assign(new EventEmitter(), {
    query: vi.fn().mockResolvedValue({ rows: [] }),
    end: vi.fn().mockResolvedValue(undefined),
  });

// Errors from the server carry a SQLSTATE and leave the session usable.
const serverError = (message: string) =>
  Object.assign(new Error(message), { code: '42501' });

const setup = () => {
  const client = createClient();
  const connect = vi.fn().mockResolvedValue(client);
  const query = vi.fn().mockResolvedValue({ rows: [] });
  const postgres = {
    query,
    connectClient: connect,
  } as unknown as Postgres;
  return {
    client,
    connect,
    query,
    postgres,
    backend: new PostgresEventStreamBackend(postgres),
  };
};

const expectClosed = (client: ReturnType<typeof setup>['client']) => {
  expect(client.end).toHaveBeenCalledOnce();
  expect(client.listenerCount('notification')).toBe(0);
  expect(client.listenerCount('error')).toBe(0);
  expect(client.listenerCount('end')).toBe(0);
};

test('Postgres backend listens on its own connection, also somewhere else', async () => {
  const { connect, postgres } = setup();
  const backend = new PostgresEventStreamBackend(postgres, {
    listenConnectionString: 'postgresql://direct:5432/db',
  });
  const subscriber = await backend.createSubscriber();

  expect(connect).toHaveBeenCalledExactlyOnceWith({
    connectionString: 'postgresql://direct:5432/db',
  });

  subscriber.close();

  const defaults = setup();
  (await defaults.backend.createSubscriber()).close();

  expect(defaults.connect).toHaveBeenCalledExactlyOnceWith({
    connectionString: undefined,
  });
});

test('Postgres backend ends a connection that connects after close()', async () => {
  const { backend, client, connect } = setup();
  const connecting = Promise.withResolvers<typeof client>();
  connect.mockReturnValueOnce(connecting.promise);
  client.end.mockRejectedValueOnce(new Error('already ended'));

  const subscriber = backend.createSubscriber();
  await backend.close();
  connecting.resolve(client);

  await expect(subscriber).rejects.toThrow('Event stream backend is closed');
  expect(client.end).toHaveBeenCalledOnce();
  expect(client.listenerCount('notification')).toBe(0);
});

test('Postgres backend ignores a failed end of its connection', async () => {
  const { backend, client } = setup();
  client.end.mockRejectedValueOnce(new Error('already ended'));
  const subscriber = await backend.createSubscriber();
  subscriber.close();
  expectClosed(client);
  await new Promise((resolve) => setImmediate(resolve));
});

test('Postgres backend maps arbitrary channels consistently and parameterizes payloads', async () => {
  const { backend, postgres, client, query } = setup();
  const channel = 'long channel 🔔 "; SELECT 1; --'.repeat(20);
  const message = "message with ' quotes and Unicode 🔔";
  const subscriber = await backend.createSubscriber();
  await subscriber.subscribe([channel], vi.fn());

  await expect(backend.publish(channel, message)).resolves.toBeUndefined();

  const wireChannel = query.mock.calls[0][1][0];

  expect(Buffer.byteLength(wireChannel)).toBeLessThanOrEqual(63);
  expect(client.query).toHaveBeenCalledExactlyOnceWith(
    `LISTEN "${wireChannel}"`,
  );
  expect(query).toHaveBeenCalledExactlyOnceWith('SELECT pg_notify($1, $2)', [
    wireChannel,
    message,
  ]);

  const sameNamespace = new PostgresEventStreamBackend(postgres);
  await sameNamespace.publish(channel, message);

  expect(query.mock.calls[1][1][0]).toBe(wireChannel);

  await backend.publish(`${channel}different`, message);

  expect(query.mock.calls[2][1][0]).not.toBe(wireChannel);

  const differentNamespace = new PostgresEventStreamBackend(postgres, {
    namespace: 'other',
  });
  await differentNamespace.publish(channel, message);

  expect(query.mock.calls[3][1][0]).not.toBe(wireChannel);

  subscriber.close();
  expectClosed(client);
});

test('Postgres backend enforces the payload limit in bytes', async () => {
  const { backend, query } = setup();
  await backend.publish('one', 'a'.repeat(7999));
  await backend.publish('one', 'é'.repeat(3999));

  await expect(backend.publish('one', 'a'.repeat(8000))).rejects.toThrow(
    RangeError,
  );
  await expect(backend.publish('one', 'é'.repeat(4000))).rejects.toThrow(
    'Postgres event messages must be smaller than 8000 bytes',
  );
  expect(query).toHaveBeenCalledTimes(2);
});

test('Postgres backend propagates publishing and connection failures', async () => {
  const { backend, query, connect, client } = setup();
  const error = new Error('database unavailable');
  query.mockRejectedValue(error);
  connect.mockRejectedValue(error);

  await expect(backend.publish('one', 'message')).rejects.toThrow(error);
  await expect(backend.createSubscriber()).rejects.toThrow(error);
  expect(client.end).not.toHaveBeenCalled();
});

test('Postgres subscribers filter channels, deduplicate listeners and handle empty payloads', async () => {
  const { backend, client, query } = setup();
  const subscriber = await backend.createSubscriber();
  const listener = vi.fn();
  const otherListener = vi.fn();
  await subscriber.subscribe([], listener);

  expect(client.query).not.toHaveBeenCalled();

  await subscriber.subscribe(['one', 'two', 'one'], listener);

  expect(client.query).toHaveBeenCalledTimes(2);

  await subscriber.subscribe(['one'], listener);
  await subscriber.subscribe(['one'], otherListener);
  await backend.publish('one', 'first');
  await backend.publish('two', 'second');
  const one = query.mock.calls[0][1][0];
  const two = query.mock.calls[1][1][0];

  client.emit('notification', { channel: 'unrelated', payload: 'ignored' });
  client.emit('notification', { channel: one, payload: 'first' });
  client.emit('notification', { channel: two, payload: 'second' });
  client.emit('notification', { channel: one, payload: '' });
  client.emit('notification', { channel: one });

  expect(listener.mock.calls).toEqual([['first'], ['second'], [''], ['']]);
  expect(otherListener.mock.calls).toEqual([['first'], [''], ['']]);

  subscriber.close();
  subscriber.close();
  expectClosed(client);
  client.emit('notification', { channel: one, payload: 'after close' });

  expect(listener).toHaveBeenCalledTimes(4);
  await expect(subscriber.subscribe(['one'], listener)).rejects.toThrow(
    'Subscriber is closed',
  );
});

test('Postgres subscriber can close before subscribing', async () => {
  const { backend, client } = setup();
  const subscriber = await backend.createSubscriber();
  subscriber.close();
  subscriber.close();
  expectClosed(client);

  expect(client.query).not.toHaveBeenCalled();
});

test('Postgres subscriber destroys partial subscriptions when LISTEN fails', async () => {
  const { backend, client } = setup();
  const error = new Error('LISTEN failed');
  client.query.mockResolvedValueOnce({ rows: [] }).mockRejectedValueOnce(error);
  const subscriber = await backend.createSubscriber();

  await expect(subscriber.subscribe(['one', 'two'], vi.fn())).rejects.toThrow(
    error,
  );

  expectClosed(client);
  subscriber.close();
  expectClosed(client);
});

test('Postgres subscriber handles closing during LISTEN without leaking another subscription', async () => {
  const { backend, client } = setup();
  let finishListen!: () => void;
  client.query.mockReturnValue(
    new Promise<void>((resolve) => {
      finishListen = resolve;
    }),
  );
  const subscriber = await backend.createSubscriber();
  const subscribing = subscriber.subscribe(['one', 'two'], vi.fn());
  subscriber.close();
  finishListen();

  await expect(subscribing).rejects.toThrow('Subscriber is closed');
  expect(client.query).toHaveBeenCalledOnce();

  expectClosed(client);
});

test('concurrent Postgres subscriptions share and await one LISTEN', async () => {
  const { backend, client, connect } = setup();
  const pending: (() => void)[] = [];
  client.query.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        pending.push(resolve);
      }),
  );
  const [first, second] = await Promise.all([
    backend.createSubscriber(),
    backend.createSubscriber(),
  ]);

  expect(connect).toHaveBeenCalledOnce();

  const firstReady = vi.fn();
  const secondReady = vi.fn();
  const subscribingFirst = first.subscribe(['one'], vi.fn()).then(firstReady);
  const subscribingSecond = second
    .subscribe(['one'], vi.fn())
    .then(secondReady);
  await Promise.resolve();

  expect(firstReady).not.toHaveBeenCalled();
  expect(secondReady).not.toHaveBeenCalled();
  expect(pending).toHaveLength(1);

  pending[0]();
  await Promise.all([subscribingFirst, subscribingSecond]);

  expect(firstReady).toHaveBeenCalledOnce();
  expect(secondReady).toHaveBeenCalledOnce();

  first.close();
  second.close();
  expectClosed(client);
});

test('Postgres subscribers share one connection and UNLISTEN unused channels', async () => {
  const { backend, client, connect, query } = setup();
  const first = await backend.createSubscriber();
  const second = await backend.createSubscriber();

  expect(connect).toHaveBeenCalledOnce();

  const firstListener = vi.fn();
  const secondListener = vi.fn();
  await first.subscribe(['shared', 'first'], firstListener);
  await second.subscribe(['shared'], secondListener);
  await backend.publish('shared', '');
  await backend.publish('first', '');
  const [shared, own] = query.mock.calls.map(([, [channel]]) => channel);

  expect(client.query.mock.calls).toEqual([
    [`LISTEN "${shared}"`],
    [`LISTEN "${own}"`],
  ]);

  client.emit('notification', { channel: shared, payload: 'both' });
  client.emit('notification', { channel: own, payload: 'first only' });

  expect(firstListener.mock.calls).toEqual([['both'], ['first only']]);
  expect(secondListener.mock.calls).toEqual([['both']]);

  first.close();

  expect(client.query).toHaveBeenLastCalledWith(`UNLISTEN "${own}"`);
  expect(client.query).toHaveBeenCalledTimes(3);
  expect(client.end).not.toHaveBeenCalled();

  client.emit('notification', { channel: shared, payload: 'second only' });

  expect(firstListener).toHaveBeenCalledTimes(2);
  expect(secondListener.mock.calls).toEqual([['both'], ['second only']]);

  // The last subscriber destroys the session instead of running UNLISTEN.
  second.close();

  expect(client.query).toHaveBeenCalledTimes(3);

  expectClosed(client);

  const next = createClient();
  connect.mockResolvedValueOnce(next);
  const third = await backend.createSubscriber();
  await third.subscribe(['shared'], vi.fn());

  expect(connect).toHaveBeenCalledTimes(2);
  expect(next.query).toHaveBeenCalledExactlyOnceWith(`LISTEN "${shared}"`);

  third.close();
  expectClosed(next);
});

test('Postgres subscriber logs UNLISTEN server errors and keeps the session', async () => {
  const { backend, client } = setup();
  const log = vi.spyOn(getLogger(), 'error').mockImplementation(() => {});
  const error = serverError('UNLISTEN failed');
  const first = await backend.createSubscriber();
  const second = await backend.createSubscriber();
  await first.subscribe(['one'], vi.fn());
  await second.subscribe(['two'], vi.fn());
  client.query.mockRejectedValueOnce(error);
  first.close();
  await vi.waitFor(() => {
    expect(log).toHaveBeenCalledExactlyOnceWith(error);
  });

  expect(client.end).not.toHaveBeenCalled();

  second.close();
  expectClosed(client);
});

test('a LISTEN server error closes only the waiting subscribers and is retried', async () => {
  const { backend, client } = setup();
  const error = serverError('LISTEN failed');
  const open = await backend.createSubscriber();
  await open.subscribe(['other'], vi.fn());
  const failing = await backend.createSubscriber();
  client.query.mockRejectedValueOnce(error);

  await expect(failing.subscribe(['one'], vi.fn())).rejects.toThrow(error);
  await expect(failing.subscribe(['one'], vi.fn())).rejects.toThrow(
    'Subscriber is closed',
  );

  const retry = await backend.createSubscriber();
  await retry.subscribe(['one'], vi.fn());

  expect(
    client.query.mock.calls.filter(([text]) => text.startsWith('LISTEN')),
  ).toHaveLength(3);
  expect(client.end).not.toHaveBeenCalled();

  open.close();
  retry.close();
  expectClosed(client);
});

test.each(['LISTEN', 'UNLISTEN'])(
  'a client-side %s failure closes the shared session',
  async (command) => {
    const { backend, client } = setup();
    const log = vi.spyOn(getLogger(), 'error').mockImplementation(() => {});
    const error = new Error('Query read timeout');
    const onError = vi.fn();
    const first = await backend.createSubscriber({ onError });
    const second = await backend.createSubscriber({ onError });
    await first.subscribe(['one'], vi.fn());
    if (command === 'LISTEN') {
      client.query.mockRejectedValueOnce(error);

      await expect(second.subscribe(['two'], vi.fn())).rejects.toThrow(error);
    } else {
      await second.subscribe(['two'], vi.fn());
      client.query.mockRejectedValueOnce(error);
      second.close();
    }
    await vi.waitFor(() => expectClosed(client));

    expect(log).toHaveBeenCalledExactlyOnceWith(error);
    expect(onError).toHaveBeenCalledWith(error);
    await expect(first.subscribe(['one'], vi.fn())).rejects.toThrow(
      'Subscriber is closed',
    );
  },
);

test('a failed query after the session closed is not logged again', async () => {
  const { backend, client } = setup();
  const log = vi.spyOn(getLogger(), 'error').mockImplementation(() => {});
  const listen = Promise.withResolvers<void>();
  client.query.mockReturnValueOnce(listen.promise);
  const subscriber = await backend.createSubscriber();
  const subscribing = subscriber.subscribe(['one'], vi.fn());
  subscriber.close();
  listen.reject(new Error('Connection terminated'));

  await expect(subscribing).rejects.toThrow('Subscriber is closed');
  expect(log).not.toHaveBeenCalled();

  expectClosed(client);
});

test('Postgres backend connects again after a failed connection', async () => {
  const { backend, connect, client } = setup();
  const error = new Error('database unavailable');
  connect.mockRejectedValueOnce(error);
  const onError = vi.fn();
  const results = await Promise.allSettled([
    backend.createSubscriber({ onError }),
    backend.createSubscriber({ onError }),
  ]);

  expect(results.map(({ status }) => status)).toEqual(['rejected', 'rejected']);
  expect(connect).toHaveBeenCalledOnce();
  expect(onError).not.toHaveBeenCalled();

  const subscriber = await backend.createSubscriber();

  expect(connect).toHaveBeenCalledTimes(2);

  subscriber.close();
  expectClosed(client);
});

test('Postgres connection errors are logged, close all subscribers and reconnect on demand', async () => {
  const { backend, client, connect } = setup();
  const log = vi.spyOn(getLogger(), 'error').mockImplementation(() => {});
  const onError = vi.fn();
  const otherOnError = vi.fn();
  const subscriber = await backend.createSubscriber({ onError });
  const other = await backend.createSubscriber({ onError: otherOnError });
  const withoutCallback = await backend.createSubscriber();
  await subscriber.subscribe(['one'], vi.fn());
  const error = new Error('connection lost');
  client.emit('error', error);

  expect(log).toHaveBeenCalledExactlyOnceWith(error);
  expect(onError).toHaveBeenCalledExactlyOnceWith(error);
  expect(otherOnError).toHaveBeenCalledExactlyOnceWith(error);

  expectClosed(client);

  expect(client.query).toHaveBeenCalledOnce();

  for (const closed of [subscriber, other, withoutCallback]) {
    closed.close();

    await expect(closed.subscribe(['one'], vi.fn())).rejects.toThrow(
      'Subscriber is closed',
    );
  }

  expect(onError).toHaveBeenCalledOnce();

  const next = createClient();
  connect.mockResolvedValueOnce(next);
  const reconnected = await backend.createSubscriber();
  await reconnected.subscribe(['one'], vi.fn());

  expect(next.query).toHaveBeenCalledOnce();

  reconnected.close();
  expectClosed(next);
});

test('Postgres subscriber releases its session when the connection ends', async () => {
  const { backend, client } = setup();
  const onError = vi.fn();
  const subscriber = await backend.createSubscriber({ onError });
  client.emit('end');

  expect(onError).toHaveBeenCalledExactlyOnceWith(
    new Error('Postgres connection ended'),
  );

  expectClosed(client);
  subscriber.close();
  expectClosed(client);
});

test('a Postgres subscriber that a listener closes gets no more messages', async () => {
  const { backend, client, query } = setup();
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
  await backend.publish('shared', '');
  const [[, [channel]]] = query.mock.calls;

  client.emit('notification', { channel, payload: 'once' });

  expect(secondListener).not.toHaveBeenCalled();
  expect(thirdListener).toHaveBeenCalledExactlyOnceWith('once');
  expect(afterClose).not.toHaveBeenCalled();

  first.close();
  expectClosed(client);
});

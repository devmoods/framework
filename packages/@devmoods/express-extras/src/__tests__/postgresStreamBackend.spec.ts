import { EventEmitter } from 'node:events';

import { type Postgres } from '@devmoods/postgres';

import { PostgresEventStreamBackend } from '../channels.js';
import { getLogger } from '../logger.js';

const setup = () => {
  const client = Object.assign(new EventEmitter(), {
    query: vi.fn().mockResolvedValue({ rows: [] }),
    release: vi.fn(),
  });
  const connect = vi.fn().mockResolvedValue(client);
  const query = vi.fn().mockResolvedValue({ rows: [] });
  const postgres = {
    query,
    getCurrentPool: () => ({ connect }),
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
  expect(client.release).toHaveBeenCalledExactlyOnceWith(true);
  expect(client.listenerCount('notification')).toBe(0);
  expect(client.listenerCount('error')).toBe(0);
  expect(client.listenerCount('end')).toBe(0);
};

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
  expect(client.release).not.toHaveBeenCalled();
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

test('concurrent Postgres subscriptions each await LISTEN completion', async () => {
  const { backend, client } = setup();
  const pending: (() => void)[] = [];
  client.query.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        pending.push(resolve);
      }),
  );
  const subscriber = await backend.createSubscriber();
  const firstReady = vi.fn();
  const secondReady = vi.fn();
  const first = subscriber.subscribe(['one'], vi.fn()).then(firstReady);
  const second = subscriber.subscribe(['one'], vi.fn()).then(secondReady);
  expect(firstReady).not.toHaveBeenCalled();
  expect(secondReady).not.toHaveBeenCalled();
  pending[0]();
  await first;
  expect(firstReady).toHaveBeenCalledOnce();
  expect(secondReady).not.toHaveBeenCalled();
  pending[1]();
  await second;
  expect(secondReady).toHaveBeenCalledOnce();
  subscriber.close();
});

test('Postgres subscriber logs connection errors and releases its session', async () => {
  const { backend, client } = setup();
  const log = vi.spyOn(getLogger(), 'error').mockImplementation(() => {});
  const subscriber = await backend.createSubscriber();
  const error = new Error('connection lost');
  client.emit('error', error);
  expect(log).toHaveBeenCalledExactlyOnceWith(error);
  expectClosed(client);
  await expect(subscriber.subscribe(['one'], vi.fn())).rejects.toThrow(
    'Subscriber is closed',
  );
});

test('Postgres subscriber releases its session when the connection ends', async () => {
  const { backend, client } = setup();
  const subscriber = await backend.createSubscriber();
  client.emit('end');
  expectClosed(client);
  subscriber.close();
  expectClosed(client);
});

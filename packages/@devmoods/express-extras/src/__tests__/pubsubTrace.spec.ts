import * as diagnosticsChannel from 'node:diagnostics_channel';
import { EventEmitter } from 'node:events';

import { type Postgres } from '@devmoods/postgres';
import { type Mock } from 'vitest';

import {
  postgresChannelName,
  PostgresEventStreamBackend,
  type PubsubTraceEvent,
  pubsubTraceChannel,
  RedisEventStreamBackend,
} from '../channels.js';
import { getLogger } from '../logger.js';
import { type RedisClient } from '../redis.js';

// The steps of the sessions, for the trace check in specs/lifecycle. These
// fakes answer in the order the commands were sent, like the servers, so the
// traces of these tests follow the model too.

const events: PubsubTraceEvent[] = [];
const collect = (message: unknown) => {
  events.push(message as PubsubTraceEvent);
};

beforeEach(() => {
  events.length = 0;
  diagnosticsChannel.subscribe('devmoods:express-extras:pubsub', collect);
  vi.spyOn(getLogger(), 'error').mockImplementation(() => {});
});

afterEach(() => {
  diagnosticsChannel.unsubscribe('devmoods:express-extras:pubsub', collect);
});

/** The steps, without the state. */
const steps = () =>
  events.map(({ backend: _b, source: _s, state: _t, ...step }) => step);

const serverError = (message: string) =>
  Object.assign(new Error(message), { code: '42501' });

const setupPostgres = () => {
  const client = Object.assign(new EventEmitter(), {
    query: vi.fn().mockResolvedValue({ rows: [] }),
    end: vi.fn().mockResolvedValue(undefined),
  });
  const postgres = {
    connectClient: vi.fn().mockResolvedValue(client),
  } as unknown as Postgres;
  return { client, backend: new PostgresEventStreamBackend(postgres) };
};

const setupRedis = () => {
  const connections: (EventEmitter & {
    subscribe: Mock;
    unsubscribe: Mock;
  })[] = [];
  const redis = {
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
  return { backend, connections };
};

// The collector of the trace check listens too, when it runs
test.skipIf(process.env.PUBSUB_TRACE_DIR)(
  'the channel has no events without a subscriber',
  async () => {
    diagnosticsChannel.unsubscribe('devmoods:express-extras:pubsub', collect);
    const publish = vi.spyOn(pubsubTraceChannel, 'publish');
    const { backend } = setupPostgres();
    const subscriber = await backend.createSubscriber();
    await subscriber.subscribe(['one'], vi.fn());
    subscriber.close();

    expect(publish).not.toHaveBeenCalled();
  },
);

test('Postgres publishes each step of its session, with the state before it', async () => {
  const { backend, client } = setupPostgres();
  const first = await backend.createSubscriber();
  const second = await backend.createSubscriber();
  await first.subscribe(['one', 'one'], vi.fn());
  client.query.mockRejectedValueOnce(serverError('LISTEN refused'));

  await expect(second.subscribe(['two'], vi.fn())).rejects.toThrow(
    'LISTEN refused',
  );

  const third = await backend.createSubscriber();
  await third.subscribe(['three'], vi.fn());
  third.close();
  client.query.mockRejectedValueOnce(new Error('Query read timeout'));

  await expect(first.subscribe(['four'], vi.fn())).rejects.toThrow(
    'Query read timeout',
  );

  await backend.close();

  await expect(backend.createSubscriber()).rejects.toThrow();

  const [one, two, three, four] = ['one', 'two', 'three', 'four'].map(
    (channel) => postgresChannelName('events', channel),
  );

  expect(steps()).toEqual([
    { step: 'createSubscriber', subscriber: 0 },
    { step: 'connectSettles', session: 0, ok: true },
    { step: 'createReturns', subscriber: 0 },
    { step: 'createSubscriber', subscriber: 1 },
    { step: 'createReturns', subscriber: 1 },
    { step: 'subscribe', subscriber: 0, channels: [one] },
    {
      step: 'commandReturns',
      session: 0,
      command: 'listen',
      channel: one,
      result: 'ok',
    },
    { step: 'resumes', subscriber: 0 },
    { step: 'subscribe', subscriber: 1, channels: [two] },
    {
      step: 'commandReturns',
      session: 0,
      command: 'listen',
      channel: two,
      result: 'serverError',
    },
    { step: 'resumes', subscriber: 1 },
    {
      step: 'commandReturns',
      session: 0,
      command: 'unlisten',
      channel: two,
      result: 'ok',
    },
    { step: 'createSubscriber', subscriber: 2 },
    { step: 'createReturns', subscriber: 2 },
    { step: 'subscribe', subscriber: 2, channels: [three] },
    {
      step: 'commandReturns',
      session: 0,
      command: 'listen',
      channel: three,
      result: 'ok',
    },
    { step: 'resumes', subscriber: 2 },
    { step: 'close', subscriber: 2 },
    { step: 'subscribe', subscriber: 0, channels: [four] },
    // The reply comes a tick later than in Redis
    {
      step: 'commandReturns',
      session: 0,
      command: 'unlisten',
      channel: three,
      result: 'ok',
    },
    {
      step: 'commandReturns',
      session: 0,
      command: 'listen',
      channel: four,
      result: 'clientError',
    },
    { step: 'resumes', subscriber: 0 },
    { step: 'backendClose' },
    { step: 'createSubscriber', subscriber: 3 },
  ]);
  expect(events.every((event) => event.backend === 'postgres')).toBe(true);
  expect(events.every((event) => event.source === backend)).toBe(true);
  expect(events[0].state).toEqual({
    closed: false,
    session: null,
    subscribers: [],
    channels: [],
    listens: [],
    commands: 0,
  });

  const close = events.find((event) => event.step === 'close')!;

  expect(close.state).toEqual({
    closed: false,
    session: 0,
    subscribers: [0, 2],
    channels: [
      [one, [0]],
      [three, [2]],
    ],
    listens: [one, three],
    commands: 4,
  });
  expect(events.at(-1)!.state).toMatchObject({ closed: true, session: null });
});

test('Postgres leaves out a command that returns after the session closed', async () => {
  const { backend, client } = setupPostgres();
  const listen = Promise.withResolvers<void>();
  client.query.mockReturnValueOnce(listen.promise);
  const subscriber = await backend.createSubscriber();
  const subscribing = subscriber.subscribe(['one'], vi.fn());
  await backend.close();
  listen.resolve();

  await expect(subscribing).rejects.toThrow('Event stream backend is closed');
  expect(steps().map(({ step }) => step)).toEqual([
    'createSubscriber',
    'connectSettles',
    'createReturns',
    'subscribe',
    'backendClose',
    'resumes',
  ]);
});

test('Redis publishes each step of its session, with the state before it', async () => {
  const { backend, connections } = setupRedis();
  const first = await backend.createSubscriber();
  const second = await backend.createSubscriber();
  await first.subscribe(['one', 'one'], vi.fn());
  const [connection] = connections;
  connection.subscribe.mockRejectedValueOnce(new Error('NOPERM'));

  await expect(second.subscribe(['two'], vi.fn())).rejects.toThrow('NOPERM');

  const third = await backend.createSubscriber();
  await third.subscribe(['three'], vi.fn());
  third.close();
  // Wait for the reply to the UNSUBSCRIBE
  await Promise.resolve();
  connection.emit('error', new Error('connection lost'));
  await backend.close();

  const [one, two, three] = connection.subscribe.mock.calls.map(
    ([channel]) => channel as string,
  );

  expect(steps()).toEqual([
    { step: 'createSubscriber', subscriber: 0 },
    { step: 'connectSettles', session: 0, ok: true },
    { step: 'createReturns', subscriber: 0 },
    { step: 'createSubscriber', subscriber: 1 },
    { step: 'createReturns', subscriber: 1 },
    { step: 'subscribe', subscriber: 0, channels: [one] },
    {
      step: 'commandReturns',
      session: 0,
      command: 'listen',
      channel: one,
      result: 'ok',
    },
    { step: 'resumes', subscriber: 0 },
    { step: 'subscribe', subscriber: 1, channels: [two] },
    {
      step: 'commandReturns',
      session: 0,
      command: 'listen',
      channel: two,
      result: 'serverError',
    },
    { step: 'resumes', subscriber: 1 },
    {
      step: 'commandReturns',
      session: 0,
      command: 'unlisten',
      channel: two,
      result: 'ok',
    },
    { step: 'createSubscriber', subscriber: 2 },
    { step: 'createReturns', subscriber: 2 },
    { step: 'subscribe', subscriber: 2, channels: [three] },
    {
      step: 'commandReturns',
      session: 0,
      command: 'listen',
      channel: three,
      result: 'ok',
    },
    { step: 'resumes', subscriber: 2 },
    { step: 'close', subscriber: 2 },
    {
      step: 'commandReturns',
      session: 0,
      command: 'unlisten',
      channel: three,
      result: 'ok',
    },
    { step: 'connectionFails', session: 0 },
    { step: 'backendClose' },
  ]);
  expect(events.every((event) => event.backend === 'redis')).toBe(true);

  const close = events.find((event) => event.step === 'close')!;

  expect(close.state).toEqual({
    closed: false,
    session: 0,
    subscribers: [0, 2],
    channels: [
      [one, [0]],
      [three, [2]],
    ],
    listens: [one, three],
    commands: 4,
  });
});

test.each(['postgres', 'redis'])(
  'an UNLISTEN that fails on %s is out of the model',
  async (name) => {
    const unlistenError = serverError('UNLISTEN failed');
    const postgres = setupPostgres();
    const redis = setupRedis();
    const backend = name === 'postgres' ? postgres.backend : redis.backend;
    const fail = () =>
      name === 'postgres'
        ? postgres.client.query.mockRejectedValueOnce(unlistenError)
        : redis.connections[0].unsubscribe.mockRejectedValueOnce(unlistenError);
    const first = await backend.createSubscriber();
    const second = await backend.createSubscriber();
    await first.subscribe(['one'], vi.fn());
    fail();
    first.close();
    await vi.waitFor(() => {
      expect(steps().at(-1)).toEqual({
        step: 'outOfModel',
        reason: 'UNLISTEN or UNSUBSCRIBE failed',
      });
    });
    second.close();
  },
);

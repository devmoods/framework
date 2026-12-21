import { randomUUID } from 'node:crypto';

import {
  MemoryEventStreamBackend,
  PostgresEventStreamBackend,
} from '@devmoods/express-extras';
import { sql } from '@devmoods/postgres';
import { type LiveEventBus } from '@nkzw/fate/server';

import { createTestPostgres } from './utils.js';

import {
  createSharedLiveBus,
  type LiveBusBackend,
  type LiveBusLogger,
  type SharedLiveBusOptions,
} from '../live.js';

const logger = () => ({
  warn: vi.fn<LiveBusLogger['warn']>(),
  error: vi.fn<LiveBusLogger['error']>(),
});

/** What a fate bus gets for one object. */
function collect(bus: LiveEventBus, type: string, id: string) {
  const events: unknown[] = [];
  const controller = new AbortController();
  bus.listen!(type, id, (event) => events.push(event), {
    signal: controller.signal,
  });
  onTestFinished(() => controller.abort());
  return events;
}

function collectConnection(
  bus: LiveEventBus,
  procedure: string,
  args: Record<string, unknown>,
) {
  const events: unknown[] = [];
  const controller = new AbortController();
  bus.listenConnection!({ procedure, args }, (event) => events.push(event), {
    signal: controller.signal,
  });
  onTestFinished(() => controller.abort());
  return events;
}

/** A promise and its resolve, like `Promise.withResolvers()`. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

/** Sends at once, like an app without transactions. */
const now = (send: () => void) => send();

/** One app process, sharing `backend` with the others. */
async function startProcess(
  backend: LiveBusBackend,
  options: Partial<SharedLiveBusOptions> = {},
) {
  const shared = createSharedLiveBus(backend, {
    afterCommit: now,
    logger: logger(),
    ...options,
  });
  await shared.resource.start();
  onTestFinished(async () => {
    await shared.resource.beforeShutdown();
    await shared.resource.stop();
  });
  return shared;
}

describe('the shared live bus', () => {
  test('gives the events of one process to the live views of all', async () => {
    const backend = new MemoryEventStreamBackend();
    const one = await startProcess(backend);
    const two = await startProcess(backend);
    const seen = collect(two.bus, 'Task', 't1');
    const listed = collectConnection(two.bus, 'Project.tasks', { id: 'p1' });

    one.bus.update('Task', 't1', { changed: ['status'] });
    one.bus.emit('Task', 't1', { data: { status: 'done' } });
    one.bus.delete('Task', 't1');
    const tasks = one.bus.connection('Project.tasks', { id: 'p1' });
    tasks.appendNode('Task', 't2');
    tasks.appendEdge('Task', 't3');
    tasks.prependNode('Task', 't4');
    tasks.prependEdge('Task', 't5');
    tasks.insertEdgeAfter('Task', 't6', 't2');
    tasks.insertEdgeBefore('Task', 't7', 't2');
    tasks.deleteEdge('Task', 't3');
    tasks.emit('invalidate');
    tasks.invalidate();
    await one.flush();

    expect(seen).toEqual([
      expect.objectContaining({
        type: 'update',
        id: 't1',
        changed: ['status'],
      }),
      expect.objectContaining({ type: 'update', id: 't1' }),
      expect.objectContaining({ type: 'delete', id: 't1' }),
    ]);
    expect(listed.map((event: any) => [event.type, event.id])).toEqual([
      ['appendNode', 't2'],
      ['appendEdge', 't3'],
      ['prependNode', 't4'],
      ['prependEdge', 't5'],
      ['insertEdgeAfter', 't6'],
      ['insertEdgeBefore', 't7'],
      ['deleteEdge', 't3'],
      ['invalidate', undefined],
      ['invalidate', undefined],
    ]);
  });

  test('gives one list its own events, without the broadcasts', async () => {
    const backend = new MemoryEventStreamBackend();
    const one = await startProcess(backend);
    const two = await startProcess(backend);
    // What fate listens with when `live.authorize` refuses the broadcasts
    const listed: unknown[] = [];
    const controller = new AbortController();
    two.bus.listenScopedConnection!(
      { procedure: 'Project.tasks', args: { id: 'p1' } },
      (event) => listed.push(event),
      { signal: controller.signal },
    );
    onTestFinished(() => controller.abort());

    one.bus.connection('Project.tasks', { id: 'p1' }).appendNode('Task', 't1');
    one.bus.connection('Project.tasks', { id: 'p2' }).appendNode('Task', 't2');
    one.bus.connection('Project.tasks').invalidate();
    await one.flush();

    expect(listed.map((event: any) => [event.type, event.id])).toEqual([
      ['appendNode', 't1'],
    ]);
  });

  test('has fate read live views again when a client connects again', () => {
    // Events sent while a client is gone are not kept
    const { bus } = createSharedLiveBus(new MemoryEventStreamBackend(), {
      afterCommit: now,
    });

    expect(bus.recoverOnReconnect).toBe(true);
  });

  test('sends nothing for a change that was not saved', async () => {
    const backend = new MemoryEventStreamBackend();
    // Like a transaction that is rolled back: the hook never runs
    const process = await startProcess(backend, { afterCommit: () => {} });
    const seen = collect(process.bus, 'Task', 't1');

    process.bus.update('Task', 't1');
    process.bus.delete('Task', 't1');
    await process.flush();

    expect(seen).toEqual([]);
  });

  test('logs when afterCommit throws, and does not throw', async () => {
    const backend = new MemoryEventStreamBackend();
    const failure = new Error('The transaction is already finished');
    const process = await startProcess(backend, {
      afterCommit: () => {
        throw failure;
      },
    });
    const log = logger();
    const other = await startProcess(backend, {
      logger: log,
      afterCommit: () => Promise.reject('not an error'),
    });

    process.bus.update('Task', 't1');
    other.bus.update('Task', 't1');
    await vi.waitFor(() => expect(log.error).toHaveBeenCalled());

    expect(log.error).toHaveBeenCalledWith(
      new Error('not an error'),
      'fate live: could not publish',
    );
  });

  test('drops what it can not read, and goes on', async () => {
    const backend = new MemoryEventStreamBackend();
    const log = logger();
    const process = await startProcess(backend, { logger: log });
    const seen = collect(process.bus, 'Task', 't1');

    for (const message of [
      'not json',
      '"a string"',
      'null',
      '[]',
      JSON.stringify({ kind: 'drop', type: 'Task', id: 't1' }),
      JSON.stringify({ kind: 'update', type: 'Task', id: {} }),
      JSON.stringify({ kind: 'update', type: 1, id: 't1' }),
      JSON.stringify({ kind: 'update', type: 'Task', id: 't1', options: 1 }),
      JSON.stringify({
        kind: 'connection',
        procedure: 'Project.tasks',
        method: 'constructor',
        params: [],
      }),
      JSON.stringify({
        kind: 'connection',
        procedure: 'Project.tasks',
        method: 'invalidate',
        params: {},
      }),
      JSON.stringify({
        kind: 'connection',
        procedure: 'Project.tasks',
        method: 'invalidate',
        params: [],
        args: [],
      }),
      JSON.stringify({ kind: 'connection', method: 'invalidate', params: [] }),
    ]) {
      await backend.publish('fate', message);
    }
    process.bus.update('Task', 't1');
    await process.flush();

    expect(log.warn).toHaveBeenCalledTimes(12);
    expect(log.warn).toHaveBeenCalledWith(
      'fate live: dropped a message it can not read',
      { message: 'not json' },
    );
    expect(seen).toEqual([expect.objectContaining({ type: 'update' })]);
  });

  test('logs a publish that fails, and does not throw', async () => {
    const backend = new MemoryEventStreamBackend();
    const log = logger();
    const process = await startProcess(backend, { logger: log });
    const failure = new RangeError('too big');
    vi.spyOn(backend, 'publish').mockRejectedValueOnce(failure);

    process.bus.update('Task', 't1');
    await process.flush();

    expect(log.error).toHaveBeenCalledWith(
      failure,
      'fate live: could not publish',
    );
  });

  test('waits at stop for the events sent before and while the server drains', async () => {
    const backend = new MemoryEventStreamBackend();
    const shared = createSharedLiveBus(backend, {
      afterCommit: now,
      logger: logger(),
    });
    await shared.resource.start();
    let release!: () => void;
    const publish = vi
      .spyOn(backend, 'publish')
      .mockImplementationOnce(
        () => new Promise<number>((resolve) => (release = () => resolve(1))),
      );

    shared.bus.update('Task', 't1');
    await shared.resource.beforeShutdown();
    // A request that commits while the server drains
    shared.bus.update('Task', 't2');
    let stopped = false;
    const stopping = shared.resource.stop().then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(stopped).toBe(false);

    release();
    await stopping;

    expect(stopped).toBe(true);
    expect(publish).toHaveBeenCalledTimes(2);
  });

  test('sends the events in order', async () => {
    const backend = new MemoryEventStreamBackend();
    const process = await startProcess(backend);
    const seen = collect(process.bus, 'Task', 't1');
    const publish = backend.publish.bind(backend);
    // The first one is slow
    const slow = deferred<void>();
    vi.spyOn(backend, 'publish').mockImplementationOnce(async (...args) => {
      await slow.promise;
      return publish(...args);
    });

    process.bus.update('Task', 't1');
    process.bus.delete('Task', 't1');
    await new Promise((resolve) => setImmediate(resolve));

    expect(seen).toEqual([]);

    slow.resolve();
    await process.flush();

    expect(seen).toEqual([
      expect.objectContaining({ type: 'update' }),
      expect.objectContaining({ type: 'delete' }),
    ]);
  });

  test('does not make the commit fail when an event can not be sent', async () => {
    const backend = new MemoryEventStreamBackend();
    const log = logger();
    const process = await startProcess(backend, {
      logger: log,
      afterCommit: (send) => {
        expect(() => send()).not.toThrow();
      },
    });

    // JSON has no bigint
    process.bus.update('Task', 't1', { data: { count: 1n } });
    await process.flush();

    expect(log.error).toHaveBeenCalledWith(
      expect.any(TypeError),
      'fate live: could not publish',
    );
  });

  test('logs an error of fate or a live view, and goes on', async () => {
    const backend = new MemoryEventStreamBackend();
    const log = logger();
    const process = await startProcess(backend, { logger: log });
    const failure = new Error('a live view broke');
    const controller = new AbortController();
    onTestFinished(() => controller.abort());
    let calls = 0;
    process.bus.listen!(
      'Task',
      't1',
      () => {
        calls++;
        if (calls === 1) {
          throw failure;
        }
      },
      { signal: controller.signal },
    );

    process.bus.update('Task', 't1');
    process.bus.update('Task', 't1');
    await process.flush();

    expect(log.error).toHaveBeenCalledWith(
      failure,
      'fate live: could not deliver an event',
    );
    expect(calls).toBe(2);
  });

  test('logs to the console by default', async () => {
    const backend = new MemoryEventStreamBackend();
    const shared = createSharedLiveBus(backend, { afterCommit: now });
    await shared.resource.start();
    onTestFinished(() => shared.resource.beforeShutdown());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await backend.publish('fate', 'not json');

    expect(warn).toHaveBeenCalledWith(
      'fate live: dropped a message it can not read',
      { message: 'not json' },
    );
  });

  test('gives up on the events at shutdown after stopTimeoutMs', () => {
    const backend = new MemoryEventStreamBackend();

    expect(
      createSharedLiveBus(backend, { afterCommit: now }).resource,
    ).toMatchObject({ stopTimeoutMs: 5000 });
    expect(
      createSharedLiveBus(backend, { afterCommit: now, stopTimeoutMs: 100 })
        .resource,
    ).toMatchObject({ stopTimeoutMs: 100 });
  });

  test('needs afterCommit', () => {
    expect(() =>
      createSharedLiveBus(new MemoryEventStreamBackend(), {
        afterCommit: undefined as never,
      }),
    ).toThrow(
      new TypeError(
        'createSharedLiveBus() needs afterCommit, like (send) => postgres.onCommit(send), or (send) => send() without transactions',
      ),
    );
  });

  test('uses its own channel', async () => {
    const backend = new MemoryEventStreamBackend();
    const one = await startProcess(backend, { channel: 'app-one' });
    const two = await startProcess(backend, { channel: 'app-two' });
    const seen = collect(two.bus, 'Task', 't1');

    one.bus.update('Task', 't1');
    await one.flush();

    expect(seen).toEqual([]);
  });
});

describe('the subscription', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
  });

  test('is made again when it is lost', async () => {
    const backend = new MemoryEventStreamBackend();
    const log = logger();
    const process = await startProcess(backend, { logger: log });
    const seen = collect(process.bus, 'Task', 't1');

    // Closes the subscribers, which get `onError`
    await backend.close();

    expect(log.warn).toHaveBeenCalledWith(
      'fate live: lost the subscription, subscribing again',
      { error: 'Event stream backend is closed' },
    );

    const reopened = new MemoryEventStreamBackend();
    const create = vi
      .spyOn(backend, 'createSubscriber')
      .mockRejectedValueOnce(new Error('still down'))
      .mockImplementation((options) => reopened.createSubscriber(options));

    await vi.advanceTimersByTimeAsync(1000);

    expect(log.error).toHaveBeenCalledWith(
      new Error('still down'),
      'fate live: could not subscribe',
    );

    await vi.advanceTimersByTimeAsync(1000);

    expect(create).toHaveBeenCalledTimes(2);

    await reopened.publish(
      'fate',
      JSON.stringify({ kind: 'update', type: 'Task', id: 't1' }),
    );

    expect(seen).toEqual([expect.objectContaining({ type: 'update' })]);
  });

  test('is not made again after shutdown', async () => {
    const backend = new MemoryEventStreamBackend();
    const log = logger();
    const shared = createSharedLiveBus(backend, {
      afterCommit: now,
      logger: log,
      retryDelayMs: 50,
    });
    await shared.resource.start();
    const create = vi.spyOn(backend, 'createSubscriber');

    // Lost, and then stopped before it subscribes again
    vi.spyOn(backend, 'createSubscriber').mockRejectedValue(new Error('down'));
    await backend.close();
    await shared.resource.beforeShutdown();
    await vi.advanceTimersByTimeAsync(1000);

    expect(create).not.toHaveBeenCalled();

    // Lost after shutdown: nothing to do
    const other = new MemoryEventStreamBackend();
    const again = createSharedLiveBus(other, { afterCommit: now, logger: log });
    await again.resource.start();
    let lose!: (error: Error) => void;
    vi.spyOn(other, 'createSubscriber').mockImplementation(async (options) => {
      lose = options!.onError!;
      return { subscribe: async () => {}, close: () => {} };
    });
    await again.resource.beforeShutdown();
    await again.resource.start();
    await again.resource.beforeShutdown();
    lose(new Error('gone'));

    expect(log.warn).toHaveBeenCalledTimes(1);
  });

  test('stops trying when it is shut down while it tries', async () => {
    const backend = new MemoryEventStreamBackend();
    const shared = createSharedLiveBus(backend, {
      afterCommit: now,
      logger: logger(),
    });
    await shared.resource.start();
    await backend.close();
    vi.spyOn(backend, 'createSubscriber').mockRejectedValue(new Error('down'));
    await vi.advanceTimersByTimeAsync(1000);
    // A failed try while stopping does not start a new one
    let fail!: (error: Error) => void;
    const create = vi
      .spyOn(backend, 'createSubscriber')
      .mockClear()
      .mockImplementation(
        () => new Promise((_resolve, reject) => (fail = reject)),
      );
    await vi.advanceTimersByTimeAsync(1000);
    await shared.resource.beforeShutdown();
    fail(new Error('down'));
    await vi.advanceTimersByTimeAsync(5000);

    expect(create).toHaveBeenCalledTimes(1);
  });

  test('is closed when it is shut down while it subscribes', async () => {
    const backend = new MemoryEventStreamBackend();
    const shared = createSharedLiveBus(backend, {
      afterCommit: now,
      logger: logger(),
    });
    const close = vi.fn();
    let created!: () => void;
    vi.spyOn(backend, 'createSubscriber').mockImplementation(
      () =>
        new Promise((resolve) => {
          created = () => resolve({ subscribe: async () => {}, close });
        }),
    );
    const starting = shared.resource.start();
    await shared.resource.beforeShutdown();
    created();
    await starting;

    expect(close).toHaveBeenCalled();

    // And while it waits for the subscribe
    let subscribed!: () => void;
    vi.spyOn(backend, 'createSubscriber').mockResolvedValue({
      subscribe: () => new Promise<void>((resolve) => (subscribed = resolve)),
      close,
    });
    const again = shared.resource.start();
    await vi.waitFor(() => expect(subscribed).toBeDefined());
    await shared.resource.beforeShutdown();
    subscribed();
    await again;

    expect(close).toHaveBeenCalledTimes(2);
  });

  test('throws at start when it can not subscribe, and can start again', async () => {
    const backend = new MemoryEventStreamBackend();
    const shared = createSharedLiveBus(backend, {
      afterCommit: now,
      logger: logger(),
    });
    const close = vi.fn();
    vi.spyOn(backend, 'createSubscriber').mockResolvedValueOnce({
      subscribe: async () => {
        throw new Error('LISTEN failed');
      },
      close,
    });

    await expect(shared.resource.start()).rejects.toThrow('LISTEN failed');
    expect(close).toHaveBeenCalled();

    // Lost while it subscribes
    vi.spyOn(backend, 'createSubscriber').mockImplementationOnce(
      async (options) => ({
        subscribe: async () => options!.onError!(new Error('lost')),
        close,
      }),
    );

    await expect(shared.resource.start()).rejects.toThrow('lost');
    expect(close).toHaveBeenCalledTimes(2);

    vi.mocked(backend.createSubscriber).mockRestore();
    await shared.resource.start();
    // Started already
    await shared.resource.start();
    await shared.resource.beforeShutdown();
  });

  test('takes onError while it is made', async () => {
    // Like Redis when it can not connect: `onError`, and then it rejects
    const backend = new MemoryEventStreamBackend();
    const shared = createSharedLiveBus(backend, {
      afterCommit: now,
      logger: logger(),
    });
    vi.spyOn(backend, 'createSubscriber').mockImplementationOnce(
      async (options) => {
        options!.onError!(new Error('connect failed'));
        throw new Error('connect failed');
      },
    );

    await expect(shared.resource.start()).rejects.toThrow('connect failed');

    // Or it resolves after `onError`, closed
    const close = vi.fn();
    vi.spyOn(backend, 'createSubscriber').mockImplementationOnce(
      async (options) => {
        options!.onError!(new Error('lost'));
        return { subscribe: async () => {}, close };
      },
    );

    await expect(shared.resource.start()).rejects.toThrow('lost');
    expect(close).toHaveBeenCalled();
  });

  test('is closed by stop() alone, like when a start is rolled back', async () => {
    const backend = new MemoryEventStreamBackend();
    const log = logger();
    const shared = createSharedLiveBus(backend, {
      afterCommit: now,
      logger: log,
    });
    await shared.resource.start();
    await shared.resource.stop();

    // Not subscribed: nothing is lost, and it does not subscribe again
    const create = vi.spyOn(backend, 'createSubscriber');
    await backend.close();
    await vi.advanceTimersByTimeAsync(5000);

    expect(log.warn).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();

    // And it can start again
    const other = new MemoryEventStreamBackend();
    create.mockImplementation((options) => other.createSubscriber(options));
    await shared.resource.start();

    expect(create).toHaveBeenCalledTimes(1);

    await shared.resource.stop();
  });

  test('keeps one subscription when it starts again while it subscribes', async () => {
    const backend = new MemoryEventStreamBackend();
    const shared = createSharedLiveBus(backend, {
      afterCommit: now,
      logger: logger(),
    });
    const made: Array<{ close: () => void; resolve: () => void }> = [];
    vi.spyOn(backend, 'createSubscriber').mockImplementation(
      () =>
        new Promise((resolve) => {
          const close = vi.fn();
          made.push({
            close,
            resolve: () => resolve({ subscribe: async () => {}, close }),
          });
        }),
    );
    const first = shared.resource.start();
    await shared.resource.beforeShutdown();
    const second = shared.resource.start();
    made[0]!.resolve();
    made[1]!.resolve();
    await Promise.all([first, second]);

    // The first one was for the start before the shutdown
    expect(made[0]!.close).toHaveBeenCalled();
    expect(made[1]!.close).not.toHaveBeenCalled();

    await shared.resource.beforeShutdown();

    expect(made[1]!.close).toHaveBeenCalled();
  });

  test('runs when it starts again, and the start before the shutdown fails', async () => {
    const backend = new MemoryEventStreamBackend();
    const log = logger();
    const shared = createSharedLiveBus(backend, {
      afterCommit: now,
      logger: log,
    });
    let fail!: (error: Error) => void;
    let lose!: (error: Error) => void;
    const subscribe = vi.fn(async () => {});
    const close = vi.fn();
    const made = deferred<{
      subscribe: typeof subscribe;
      close: typeof close;
    }>();
    const create = vi
      .spyOn(backend, 'createSubscriber')
      .mockImplementationOnce(
        () => new Promise((_resolve, reject) => (fail = reject)),
      )
      .mockImplementationOnce((options) => {
        lose = options!.onError!;
        return made.promise;
      });
    const first = shared.resource.start();
    await shared.resource.beforeShutdown();
    const second = shared.resource.start();
    fail(new Error('down'));

    await expect(first).rejects.toThrow('down');

    made.resolve({ subscribe, close });
    await second;

    expect(subscribe).toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();

    // It runs: when it is lost, it subscribes again
    create.mockImplementation(async () => ({ subscribe, close }));
    lose(new Error('gone'));
    await vi.advanceTimersByTimeAsync(1000);

    expect(create).toHaveBeenCalledTimes(3);

    await shared.resource.beforeShutdown();
  });

  test('a retry from before the shutdown does not try again after a new start', async () => {
    const backend = new MemoryEventStreamBackend();
    const log = logger();
    const shared = createSharedLiveBus(backend, {
      afterCommit: now,
      logger: log,
    });
    await shared.resource.start();
    let fail!: (error: Error) => void;
    const create = vi
      .spyOn(backend, 'createSubscriber')
      .mockImplementationOnce(
        () => new Promise((_resolve, reject) => (fail = reject)),
      );
    // Lost: the timer tries again, and waits for the backend
    await backend.close();
    await vi.advanceTimersByTimeAsync(1000);

    expect(create).toHaveBeenCalledTimes(1);

    await shared.resource.beforeShutdown();
    const other = new MemoryEventStreamBackend();
    create.mockImplementation((options) => other.createSubscriber(options));
    await shared.resource.start();

    expect(create).toHaveBeenCalledTimes(2);

    // The old try fails: the new start has its own subscription
    fail(new Error('down'));
    await vi.advanceTimersByTimeAsync(5000);

    expect(create).toHaveBeenCalledTimes(2);

    await shared.resource.beforeShutdown();
  });
});

describe('with Postgres', () => {
  const postgres = createTestPostgres();

  afterAll(() => postgres.end());

  test('does not make the commit wait for the events', async () => {
    const backend = new MemoryEventStreamBackend();
    const held = deferred<number>();
    vi.spyOn(backend, 'publish').mockReturnValueOnce(held.promise);
    const process = await startProcess(backend, {
      afterCommit: (send) => postgres.onCommit(send),
    });

    // Would wait for ever if the commit hook waited for the publish
    await postgres.transaction(async () => {
      process.bus.update('Task', 't1');
    });

    held.resolve(1);
    await process.flush();
  });

  test('sends the events of a transaction when it commits, and not before', async () => {
    const namespace = `fate_${randomUUID().slice(0, 8)}`;
    const processes = [];

    for (let n = 0; n < 2; n++) {
      // Two processes: each has its own backend
      processes.push(
        await startProcess(
          new PostgresEventStreamBackend(postgres, { namespace }),
          {
            afterCommit: (send) => postgres.onCommit(send),
          },
        ),
      );
    }
    const [one, two] = processes as [
      ReturnType<typeof createSharedLiveBus>,
      ReturnType<typeof createSharedLiveBus>,
    ];
    const seen = collect(two.bus, 'Task', 't1');

    await expect(
      postgres.transaction(async () => {
        await postgres.query(sql`SELECT 1`);
        one.bus.update('Task', 't1', { changed: ['title'] });
        throw new Error('rolled back');
      }),
    ).rejects.toThrow('rolled back');

    await postgres.transaction(async () => {
      one.bus.update('Task', 't1', { changed: ['status'] });
      await postgres.query(sql`SELECT 1`);

      expect(seen).toEqual([]);
    });
    await one.flush();

    await vi.waitFor(() =>
      expect(seen).toEqual([
        expect.objectContaining({ type: 'update', changed: ['status'] }),
      ]),
    );
  });

  test('takes backend.close() while it connects', async () => {
    const backend = new PostgresEventStreamBackend(postgres, {
      namespace: `fate_${randomUUID().slice(0, 8)}`,
    });
    const shared = createSharedLiveBus(backend, {
      afterCommit: now,
      logger: logger(),
    });
    const starting = shared.resource.start();
    // `onError` while `createSubscriber()` waits for the connection
    await backend.close();

    await expect(starting).rejects.toThrow('Event stream backend is closed');
  });
});

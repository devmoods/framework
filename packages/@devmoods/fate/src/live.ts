import { createLiveEventBus, type LiveEventBus } from '@nkzw/fate/server';

/**
 * fate's live bus is in memory, so a change made in one process only reaches
 * the live views connected to that process. This bus sends every event
 * through an event stream backend first (like `PostgresEventStreamBackend`
 * from express-extras, with `NOTIFY`), and each process gives the events it
 * gets to its own fate bus.
 *
 * With `afterCommit`, the events are sent after the transaction they are made
 * in commits, and dropped when it is rolled back. So a live view never shows
 * a change that was not saved. They are sent one at a time, in order, and
 * the commit does not wait for them.
 */

/** What the bus needs of an `EventStreamBackend` from express-extras. */
export interface LiveBusBackend {
  publish: (channel: string, message: string) => Promise<unknown>;
  createSubscriber: (options?: {
    onError?: (error: Error) => void;
  }) => Promise<{
    subscribe: (
      channels: string[],
      listener: (message: string) => void,
    ) => Promise<void>;
    close: () => void;
  }>;
}

/** Like the logger of express-extras. */
export interface LiveBusLogger {
  warn: (message: string, attributes?: Record<string, unknown>) => void;
  error: (error: Error, message: string) => void;
}

export interface SharedLiveBusOptions {
  /**
   * Runs `send` after the current transaction commits, or now without one:
   * `(send) => postgres.onCommit(send)`. With `PostgresEventStreamBackend`
   * it must wait for the commit: a `NOTIFY` in the transaction would be a
   * second query at the same time on its connection. `(send) => send()`
   * sends at once, for apps without transactions.
   */
  afterCommit: (send: () => void) => Promise<void> | void;
  /** The channel on the backend. Defaults to `fate`. */
  channel?: string;
  /** Defaults to `console`. */
  logger?: LiveBusLogger;
  /** How long to wait before subscribing again, in ms. Defaults to 1000. */
  retryDelayMs?: number;
  /**
   * How long `resource.stop()` waits for the events being sent, in ms. Then
   * the app shuts down without them. Defaults to 5000.
   */
  stopTimeoutMs?: number;
}

type ConnectionHandle = ReturnType<LiveEventBus['connection']>;

type LiveMessage =
  | {
      kind: 'update' | 'emit' | 'delete';
      type: string;
      id: string | number;
      options?: Record<string, unknown>;
    }
  | {
      kind: 'connection';
      procedure: string;
      args?: Record<string, unknown>;
      method: keyof ConnectionHandle;
      params: unknown[];
    };

const connectionMethods = new Set<string>([
  'appendEdge',
  'appendNode',
  'deleteEdge',
  'emit',
  'insertEdgeAfter',
  'insertEdgeBefore',
  'invalidate',
  'prependEdge',
  'prependNode',
] satisfies Array<keyof ConnectionHandle>);

const entityKinds = new Set(['update', 'emit', 'delete']);

const asError = (error: unknown) =>
  error instanceof Error ? error : new Error(String(error));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isId = (value: unknown): value is string | number =>
  typeof value === 'string' || typeof value === 'number';

/** The message, when it is one this bus sends. */
function parse(raw: string): LiveMessage | null {
  let message: unknown;
  try {
    message = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(message)) {
    return null;
  }
  const options = message.options;
  if (
    entityKinds.has(message.kind as string) &&
    typeof message.type === 'string' &&
    isId(message.id) &&
    (options === undefined || isRecord(options))
  ) {
    return message as LiveMessage;
  }
  const args = message.args;
  if (
    message.kind === 'connection' &&
    typeof message.procedure === 'string' &&
    connectionMethods.has(message.method as string) &&
    Array.isArray(message.params) &&
    (args === undefined || isRecord(args))
  ) {
    return message as LiveMessage;
  }
  return null;
}

export function createSharedLiveBus(
  backend: LiveBusBackend,
  {
    afterCommit,
    channel = 'fate',
    logger = console,
    retryDelayMs = 1000,
    stopTimeoutMs = 5000,
  }: SharedLiveBusOptions,
) {
  if (typeof afterCommit !== 'function') {
    throw new TypeError(
      'createSharedLiveBus() needs afterCommit, like (send) => postgres.onCommit(send), or (send) => send() without transactions',
    );
  }
  const local = createLiveEventBus();
  type Subscriber = Awaited<ReturnType<LiveBusBackend['createSubscriber']>>;
  let subscriber: Subscriber | null = null;
  let stopped = true;
  // Counts the shutdowns. A `connect()` from before the last one closes what
  // it makes, and does not try again, also when `start()` was called since.
  let generation = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  // The events are sent one at a time, in order: two queries at once could
  // arrive in the other order. `flush()` and a shutdown wait for the last
  // one.
  let last: Promise<void> = Promise.resolve();

  function deliver(raw: string) {
    const message = parse(raw);
    if (!message) {
      logger.warn('fate live: dropped a message it can not read', {
        message: raw.slice(0, 200),
      });
      return;
    }
    // fate and the live views it calls run in the listener of the backend.
    // An error there would skip the other listeners, or crash the process.
    try {
      if (message.kind === 'connection') {
        const handle = local.connection(message.procedure, message.args);
        (handle[message.method] as (...params: unknown[]) => void)(
          ...message.params,
        );
      } else {
        local[message.kind](message.type, message.id, message.options);
      }
    } catch (error) {
      logger.error(asError(error), 'fate live: could not deliver an event');
    }
  }

  function publish(message: LiveMessage) {
    const send = () => {
      last = last
        .then(() => backend.publish(channel, JSON.stringify(message)))
        .then(
          () => {},
          (error: unknown) => {
            // The data is saved. A lost event only makes live views wait
            // for the next change. It is not thrown, since a commit hook
            // that throws makes `postgres.transaction()` throw.
            logger.error(asError(error), 'fate live: could not publish');
          },
        );
      // Not `last`: the commit does not wait for the events, so a slow
      // publish does not make every transaction slow
    };
    // `afterCommit` may throw, like `onCommit()` in a transaction that is
    // over. The change is still saved, so it is only logged.
    void (async () => afterCommit(send))().catch((error: unknown) => {
      logger.error(asError(error), 'fate live: could not publish');
    });
  }

  /** The bus runs, and no shutdown came since `connect(gen)` was called. */
  const isCurrent = (gen: number) => !stopped && gen === generation;

  function scheduleConnect() {
    clearTimeout(retry);
    const gen = generation;
    retry = setTimeout(() => {
      void connect(gen).catch((error: unknown) => {
        logger.error(asError(error), 'fate live: could not subscribe');
        if (isCurrent(gen)) {
          scheduleConnect();
        }
      });
    }, retryDelayMs);
  }

  async function connect(gen: number) {
    let lost: Error | null = null;
    // The backend can call `onError` while `createSubscriber()` waits, like
    // Redis when it can not connect. `created` is not set then.
    let isCreated = false;
    const created = await backend.createSubscriber({
      onError(error) {
        lost = error;
        // Lost before it was ready, `connect()` throws below. Or closed by
        // a shutdown, which clears `subscriber` first.
        if (!isCreated || subscriber !== created) {
          return;
        }
        subscriber = null;
        // Events sent while it is down are lost. Live views stay as they
        // are until the next change, or until the client connects again.
        logger.warn('fate live: lost the subscription, subscribing again', {
          error: error.message,
        });
        scheduleConnect();
      },
    });
    isCreated = true;
    try {
      if (isCurrent(gen)) {
        await created.subscribe([channel], deliver);
      }
      if (lost) {
        throw lost;
      }
    } catch (error) {
      created.close();
      throw error;
    }
    if (!isCurrent(gen)) {
      created.close();
      return;
    }
    subscriber = created;
  }

  /** Stops subscribing, and closes the subscription. */
  function shutDown() {
    stopped = true;
    generation++;
    clearTimeout(retry);
    const current = subscriber;
    subscriber = null;
    current?.close();
  }

  const connectionHandle = (
    procedure: string,
    args?: Record<string, unknown>,
  ): ConnectionHandle => {
    const send =
      (method: keyof ConnectionHandle) =>
      (...params: unknown[]) =>
        publish({ kind: 'connection', procedure, args, method, params });
    return {
      appendEdge: send('appendEdge'),
      appendNode: send('appendNode'),
      deleteEdge: send('deleteEdge'),
      emit: send('emit'),
      insertEdgeAfter: send('insertEdgeAfter'),
      insertEdgeBefore: send('insertEdgeBefore'),
      invalidate: send('invalidate'),
      prependEdge: send('prependEdge'),
      prependNode: send('prependNode'),
    };
  };

  const bus: LiveEventBus = {
    // Live views listen here. The events come in through `deliver`.
    subscribe: local.subscribe,
    subscribeConnection: local.subscribeConnection,
    listen: local.listen,
    listenConnection: local.listenConnection,
    // One list without the broadcasts to all lists of its procedure. fate
    // needs it when `live.authorize` refuses the broadcasts
    listenScopedConnection: local.listenScopedConnection,
    // The bus can not send the events a client missed while its stream was
    // down, so fate reads its live views again when it connects again
    recoverOnReconnect: true,
    update: (type, id, options) =>
      publish({ kind: 'update', type, id, options }),
    emit: (type, id, options) => publish({ kind: 'emit', type, id, options }),
    delete: (type, id, options) =>
      publish({ kind: 'delete', type, id, options }),
    connection: connectionHandle,
  };

  /** Resolves when the events sent so far are published, or failed. */
  async function flush() {
    let current: Promise<void>;

    do {
      current = last;
      await current;
    } while (current !== last);
  }

  return {
    /** Give it to `createFateServer({ live })`. */
    bus,
    flush,
    /**
     * An `AppResource` for express-extras: it subscribes at start, stops
     * listening before the server drains, and waits for the events that are
     * being sent after it. Requests that commit while the server drains
     * still send events, so list it after the Postgres resource: resources
     * stop in reverse order. `stop()` also stops listening, for a failed
     * start, which only calls `stop()`.
     */
    resource: {
      name: 'fate-live',
      async start() {
        if (!stopped) {
          return;
        }
        stopped = false;
        const gen = generation;
        try {
          await connect(gen);
        } catch (error) {
          // A shutdown and a new start since then have their own
          if (gen === generation) {
            stopped = true;
          }
          throw error;
        }
      },
      async beforeShutdown() {
        shutDown();
      },
      async stop() {
        shutDown();
        await flush();
      },
      stopTimeoutMs,
    },
  };
}

export type SharedLiveBus = ReturnType<typeof createSharedLiveBus>;

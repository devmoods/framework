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
  let subscriber: Awaited<
    ReturnType<LiveBusBackend['createSubscriber']>
  > | null = null;
  let stopped = true;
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

  function scheduleConnect() {
    clearTimeout(retry);
    retry = setTimeout(() => {
      void connect().catch((error: unknown) => {
        logger.error(asError(error), 'fate live: could not subscribe');
        if (!stopped) {
          scheduleConnect();
        }
      });
    }, retryDelayMs);
  }

  async function connect() {
    let lost: Error | null = null;
    const created = await backend.createSubscriber({
      onError(error) {
        lost = error;
        // Lost before it was ready, `connect()` throws below. Or closed by
        // `beforeShutdown()`, which clears `subscriber` first.
        if (subscriber !== created) {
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
    try {
      if (!stopped) {
        await created.subscribe([channel], deliver);
      }
      if (lost) {
        throw lost;
      }
    } catch (error) {
      created.close();
      throw error;
    }
    if (stopped) {
      created.close();
      return;
    }
    subscriber = created;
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
     * stop in reverse order.
     */
    resource: {
      name: 'fate-live',
      async start() {
        if (!stopped) {
          return;
        }
        stopped = false;
        try {
          await connect();
        } catch (error) {
          stopped = true;
          throw error;
        }
      },
      async beforeShutdown() {
        stopped = true;
        clearTimeout(retry);
        const current = subscriber;
        subscriber = null;
        current?.close();
      },
      stop: flush,
      stopTimeoutMs,
    },
  };
}

export type SharedLiveBus = ReturnType<typeof createSharedLiveBus>;

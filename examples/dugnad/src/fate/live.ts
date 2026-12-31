import {
  type AppResource,
  type EventStreamBackend,
  type EventStreamSubscriber,
  getLogger,
  postgresChannelName,
  PostgresEventStreamBackend,
} from '@devmoods/express-extras';
import { createLiveEventBus, type LiveEventBus } from '@nkzw/fate/server';

import { postgres } from '../api/setup.js';

const logger = getLogger();

/**
 * fate's event bus is in memory, so an update made in one process only
 * reaches the live views connected to that process. This sends every event
 * through PostgreSQL `NOTIFY` first, and each process gives the ones it gets
 * to its own fate bus.
 *
 * The events are sent after the transaction they are made in commits, and
 * dropped if it is rolled back, so a live view never shows a change that was
 * not saved. fate's bus has no way to wait, so this is done with
 * `postgres.onCommit()`.
 */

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
      method: string;
      params: unknown[];
    }
  | { kind: 'closeStreams'; userId: string };

const NAMESPACE = 'dugnad';
const CHANNEL = 'fate';

/**
 * How long a live stream can stay open. The client then connects again, and
 * the session is checked again. So a session that ended is out by then, also
 * when the message from `closeStreams()` is lost.
 */
const STREAM_EXPIRES_MS = 15 * 60 * 1000;

const asError = (error: unknown) =>
  error instanceof Error ? error : new Error(String(error));

export function createSharedLiveEventBus(
  backend: EventStreamBackend,
  {
    afterCommit,
  }: {
    /** Runs the hook after the current transaction, or now without one. */
    afterCommit: (hook: () => Promise<void>) => Promise<void>;
  },
) {
  const local = createLiveEventBus();
  let subscriber: EventStreamSubscriber | null = null;
  let stopped = false;
  // Chaining Promise.all([pending, sent]) kept one result array per event.
  const pending = new Set<Promise<void>>();
  // Aborted to close the streams of a user, by user id
  const streams = new Map<
    string,
    { controller: AbortController; requests: number }
  >();

  function deliver(raw: string) {
    let message: LiveMessage;
    try {
      message = JSON.parse(raw) as LiveMessage;
    } catch {
      logger.warn('fate live: dropped a message that is not JSON');
      return;
    }
    if (message.kind === 'connection') {
      const handle = local.connection(message.procedure, message.args);
      const method = handle[message.method as keyof typeof handle] as
        | ((...params: unknown[]) => void)
        | undefined;
      if (typeof method !== 'function') {
        logger.warn('fate live: unknown connection event', {
          method: message.method,
        });
        return;
      }
      method(...message.params);
      return;
    }
    if (message.kind === 'closeStreams') {
      const group = streams.get(message.userId);
      streams.delete(message.userId);
      group?.controller.abort();
      return;
    }
    local[message.kind](message.type, message.id, message.options as never);
  }

  function publish(message: LiveMessage) {
    publishAfterCommit(() => backend.publish(CHANNEL, JSON.stringify(message)));
  }

  function publishAfterCommit(write: () => Promise<unknown>) {
    const send = async () => {
      const sent = write()
        .then(() => {})
        .catch((error: unknown) => {
          // The data is saved. A lost event only makes live views wait for
          // the next change.
          logger.error(asError(error), 'fate live: could not publish');
        });
      pending.add(sent);
      try {
        await sent;
      } finally {
        pending.delete(sent);
      }
    };
    void afterCommit(send).catch((error: unknown) => {
      logger.error(asError(error), 'fate live: could not publish');
    });
  }

  async function connect() {
    subscriber = await backend.createSubscriber({
      onError(error) {
        logger.warn('fate live: lost the subscription, connecting again', {
          error,
        });
        subscriber = null;
        // Events sent while it was down are lost. Live views stay as they
        // are until the next change, or until the client connects again.
        if (!stopped) {
          setTimeout(() => void connect().catch(retry), 1000);
        }
      },
    });
    await subscriber.subscribe([CHANNEL], deliver);
  }

  function retry(error: unknown) {
    logger.error(asError(error), 'fate live: could not subscribe');
    if (!stopped) {
      setTimeout(() => void connect().catch(retry), 5000);
    }
  }

  const connectionHandle = (
    procedure: string,
    args?: Record<string, unknown>,
  ): ReturnType<LiveEventBus['connection']> => {
    const send =
      (method: string) =>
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
    // Subscriptions are local: the events come in through `deliver`
    subscribe: local.subscribe,
    subscribeConnection: local.subscribeConnection,
    listen: local.listen,
    listenConnection: local.listenConnection,
    // One list without the broadcasts to all lists of its procedure. fate
    // needs it, since `live.authorize` in `server.ts` refuses the broadcasts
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

  /** Wait for the publishes in progress when flush is called. */
  const flush = () => Promise.all(pending);

  const resource: AppResource = {
    name: 'fate-live',
    async start() {
      stopped = false;
      await connect();
    },
    async beforeShutdown() {
      stopped = true;
      subscriber?.close();
      subscriber = null;
      await flush();
    },
  };

  /** fate checks the session on the stream GET and each control POST. */
  function getStreamSession(userId: string, lifetime: DisposableStack) {
    const group = streams.get(userId) ?? {
      controller: new AbortController(),
      requests: 0,
    };

    lifetime.defer(() => {
      group.requests--;
      // A reconnect after closeStreams() can already have a new controller.
      if (group.requests === 0 && streams.get(userId) === group) {
        streams.delete(userId);
      }
    });

    group.requests++;
    streams.set(userId, group);
    return {
      key: userId,
      expiresAt: Date.now() + STREAM_EXPIRES_MS,
      signal: group.controller.signal,
    };
  }

  return {
    bus,
    publishAfterCommit,
    resource,
    getStreamSession,
    /**
     * Closes the live streams of a user in all processes. Call it after
     * `auth.endSessions()`: an open stream does not check the session. Those
     * who are still logged in connect again by themselves.
     */
    closeStreams: (userId: string) => publish({ kind: 'closeStreams', userId }),
    flush,
  };
}

export const live = createSharedLiveEventBus(
  new PostgresEventStreamBackend(postgres, { namespace: NAMESPACE }),
  { afterCommit: (hook) => postgres.onCommit(hook) },
);

/** One query per 200 tasks. Each NOTIFY still carries just one task. */
export function publishTaskChanges(
  tasks: { id: string }[],
  change: 'delete' | 'unassign',
) {
  const options = { changed: ['assignee'] };
  if (tasks.length === 1) {
    const { id } = tasks[0]!;
    if (change === 'delete') {
      live.bus.delete('Task', id);
    } else {
      live.bus.update('Task', id, options);
    }
    return;
  }

  const batchSize = 200;

  for (let i = 0; i < tasks.length; i += batchSize) {
    const batch = tasks.slice(i, i + batchSize);
    live.publishAfterCommit(() => {
      // The IDs are distinct UUIDs from the database, so messages cannot
      // coincide or reach the 8000-byte limit.
      const messages = batch.map(({ id }) => {
        const event: LiveMessage =
          change === 'delete'
            ? { kind: 'delete', type: 'Task', id }
            : { kind: 'update', type: 'Task', id, options };
        return JSON.stringify(event);
      });
      return postgres.query(
        'SELECT pg_notify($1, message) FROM unnest($2::text[]) AS message',
        [postgresChannelName(NAMESPACE, CHANNEL), messages],
      );
    });
  }
}

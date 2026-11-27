import { createHash } from 'node:crypto';

import { config } from '@devmoods/config';
import { standardValidate, ValidationError } from '@devmoods/fetch';
import { escapePostgresIdentifier, type Postgres } from '@devmoods/postgres';
import { type StandardSchemaV1 } from '@standard-schema/spec';
import { type Request } from 'express';

import { requestContext } from './context.js';
import { getLogger } from './logger.js';
import { type RedisClient } from './redis.js';
import { type ExtractParams, type TypedRequestHandler } from './router.js';
import { writeChunk, type ClientState } from './streams.js';

const logger = getLogger();

const defaultGetIdFromMessage: EventStreamSseOptions<StandardSchemaV1>['getIdFromMessage'] =
  (message: unknown) => {
    /* v8 ignore next -- @preserve */
    if (typeof message === 'object' && message !== null && 'id' in message) {
      return `${message.id}`;
    }
    return undefined;
  };

export interface EventStreamSseOptions<Schema extends StandardSchemaV1> {
  channels: (req: Request) => string[] | Promise<string[]>;
  getIdFromMessage?: (
    message: StandardSchemaV1.InferOutput<Schema>,
  ) => string | undefined;
}

export interface EventStreamSubscriber {
  /** Subscribe to logical channel names; any transport-specific prefixes belong to the backend. */
  subscribe: (
    channels: string[],
    listener: (message: string) => void,
  ) => Promise<void>;
  close: () => void;
}

export interface EventStreamBackend {
  /** Publish to a logical channel, returning a subscriber count when the backend provides one. */
  publish: (channel: string, message: string) => Promise<number | void>;
  createSubscriber: () => Promise<EventStreamSubscriber>;
}

/** In-process Pub/Sub. Share an instance to share channels; messages are not retained. */
export class MemoryEventStreamBackend implements EventStreamBackend {
  private subscribers = new Set<Map<string, Set<(message: string) => void>>>();

  async publish(channel: string, message: string): Promise<number> {
    const deliveries = [...this.subscribers].map((subscriptions) => [
      ...(subscriptions.get(channel) ?? []),
    ]);
    let count = 0;
    for (const listeners of deliveries) {
      if (listeners.length > 0) {
        count++;
        for (const listener of listeners) {
          listener(message);
        }
      }
    }
    return count;
  }

  async createSubscriber(): Promise<EventStreamSubscriber> {
    const subscriptions = new Map<string, Set<(message: string) => void>>();
    let closed = false;
    return {
      subscribe: async (channels, listener) => {
        if (closed) {
          throw new Error('Subscriber is closed');
        }
        for (const channel of channels) {
          let listeners = subscriptions.get(channel);
          if (!listeners) {
            listeners = new Set();
            subscriptions.set(channel, listeners);
          }
          listeners.add(listener);
        }
        this.subscribers.add(subscriptions);
      },
      close: () => {
        closed = true;
        this.subscribers.delete(subscriptions);
        subscriptions.clear();
      },
    };
  }
}

export class RedisEventStreamBackend implements EventStreamBackend {
  redis: RedisClient;
  private keyPrefix: string;

  constructor(redis: RedisClient) {
    this.redis = redis;
    this.keyPrefix = `${config.REDIS_KEY_PREFIX}events:`;
  }

  publish(channel: string, message: string) {
    return this.redis.publish(`${this.keyPrefix}${channel}`, message);
  }

  async createSubscriber(): Promise<EventStreamSubscriber> {
    const subscriber = this.redis.duplicate();
    /* v8 ignore next -- @preserve */
    subscriber.on('error', (error) => {
      logger.error(error);
    });
    await subscriber.connect();
    let closed = false;
    return {
      subscribe: async (channels, listener) => {
        if (closed) {
          throw new Error('Subscriber is closed');
        }
        await subscriber.subscribe(
          channels.map((channel) => `${this.keyPrefix}${channel}`),
          listener,
        );
        if (closed) {
          throw new Error('Subscriber is closed');
        }
      },
      close: () => {
        if (closed) {
          return;
        }
        closed = true;
        void Promise.resolve(subscriber.close()).catch((error) => {
          logger.error(error);
        });
      },
    };
  }
}

export interface PostgresEventStreamBackendOptions {
  /** Isolate streams sharing a database. Defaults to "events". */
  namespace?: string;
}

/** LISTEN/NOTIFY Pub/Sub. Each subscriber holds a pool connection until closed. */
export class PostgresEventStreamBackend implements EventStreamBackend {
  private postgres: Postgres;
  private namespace: string;

  constructor(
    postgres: Postgres,
    { namespace = 'events' }: PostgresEventStreamBackendOptions = {},
  ) {
    this.postgres = postgres;
    this.namespace = namespace;
  }

  private channelName(channel: string): string {
    // Keep arbitrary logical channels within PostgreSQL's 63-byte identifier limit.
    const hash = createHash('sha256')
      .update(JSON.stringify([this.namespace, channel]))
      .digest('base64url');
    return `events_${hash}`;
  }

  async publish(channel: string, message: string): Promise<void> {
    if (Buffer.byteLength(message, 'utf8') >= 8000) {
      throw new RangeError(
        'Postgres event messages must be smaller than 8000 bytes',
      );
    }
    // Use the wrapper so notifications participate in the current transaction.
    await this.postgres.query('SELECT pg_notify($1, $2)', [
      this.channelName(channel),
      message,
    ]);
  }

  async createSubscriber(): Promise<EventStreamSubscriber> {
    // LISTEN needs its own session, independent of request transactions.
    const client = await this.postgres.getCurrentPool().connect();
    const subscriptions = new Map<string, Set<(message: string) => void>>();
    let closed = false;

    const onNotification = (notification: {
      channel: string;
      payload?: string;
    }) => {
      for (const listener of [
        ...(subscriptions.get(notification.channel) ?? []),
      ]) {
        listener(notification.payload ?? '');
      }
    };
    const close = () => {
      if (closed) {
        return;
      }
      closed = true;
      subscriptions.clear();
      client.off('notification', onNotification);
      client.off('error', onError);
      client.off('end', close);
      // Destroy the session so LISTEN state can never leak to another pool user.
      client.release(true);
    };
    const onError = (error: Error) => {
      logger.error(error);
      close();
    };
    client.on('notification', onNotification);
    client.on('error', onError);
    client.on('end', close);

    return {
      subscribe: async (channels, listener) => {
        if (closed) {
          throw new Error('Subscriber is closed');
        }
        try {
          for (const channel of new Set(
            channels.map((value) => this.channelName(value)),
          )) {
            let listeners = subscriptions.get(channel);
            if (!listeners) {
              listeners = new Set();
              subscriptions.set(channel, listeners);
            }
            listeners.add(listener);
            // Repeating LISTEN is harmless and also awaits concurrent subscriptions.
            await client.query(`LISTEN ${escapePostgresIdentifier(channel)}`);
            if (closed) {
              throw new Error('Subscriber is closed');
            }
          }
        } catch (error) {
          close();
          throw error;
        }
      },
      close,
    };
  }
}

export interface EventStreamOptions<Schema extends StandardSchemaV1> {
  schema: Schema;
  heartbeatInterval?: number;
}

export function createEventStream<
  Channels extends string,
  Schema extends StandardSchemaV1,
>(backend: EventStreamBackend, options: EventStreamOptions<Schema>) {
  const subscribers = new Set<() => void>();

  const sse = <const Path extends string>({
    channels,
    getIdFromMessage = defaultGetIdFromMessage,
  }: EventStreamSseOptions<Schema>): TypedRequestHandler<
    ExtractParams<Path>,
    any,
    any,
    any
  > => {
    return async (req, res, next) => {
      let subscriber: EventStreamSubscriber | undefined;
      let subscriberClosed = false;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let closed = false;

      const state: ClientState = {
        draining: false,
        queue: [],
        maxQueue: 1000,
      };

      const store = requestContext.getStore();
      const { socket } = req;
      let headersWritten = false;
      let resolveReady!: () => void;
      const readyPromise = new Promise<void>((resolve) => {
        resolveReady = resolve;
      });
      const withStore = (fn: () => void) =>
        store ? requestContext.run(store, fn) : fn();

      const closeSubscriber = () => {
        if (!subscriber || subscriberClosed) {
          return;
        }
        subscriberClosed = true;
        subscriber.close();
      };

      const close = () => {
        if (closed) {
          closeSubscriber();
          return;
        }
        closed = true;
        resolveReady();
        withStore(() => {
          logger.info('event stream close');
          if (heartbeat) {
            clearInterval(heartbeat);
          }
          closeSubscriber();
        });
      };

      const gracefulClose = () => {
        /* v8 ignore next -- @preserve */
        if (closed) {
          return;
        }

        /* v8 ignore next -- @preserve */
        if (!res.writableEnded) {
          writeChunk(res, 'event: close\ndata: shutdown\n\n', state);
          res.end();
        }

        close();
      };

      const cleanup = () => {
        res.off('close', cleanup);
        res.off('finish', cleanup);
        req.off('aborted', cleanup);
        socket?.off('error', cleanup);
        subscribers.delete(gracefulClose);
        close();
      };

      const isDisconnected = () =>
        closed || req.readableAborted || res.destroyed || res.writableEnded;

      subscribers.add(gracefulClose);
      res.on('close', cleanup);
      res.on('finish', cleanup);
      req.on('aborted', cleanup);
      socket?.on('error', cleanup);

      try {
        subscriber = await backend.createSubscriber();
        if (isDisconnected()) {
          cleanup();
          return;
        }

        const listener = (value: unknown) => {
          try {
            withStore(() => {
              /* v8 ignore next -- @preserve */
              if (!res.writableEnded && !res.destroyed) {
                const rawId = getIdFromMessage?.(value);
                const id = rawId?.replace(/[\r\n]+/g, '');
                const event = `${id ? `id: ${id}\n` : ''}event: data\ndata: ${JSON.stringify(value)}\n\n`;
                writeChunk(res, event, state);
              }
            });
          } catch (error: any) {
            /* v8 ignore next -- @preserve */
            logger.error(error);
          }
        };

        const _channels = await channels(req as any);
        if (isDisconnected()) {
          cleanup();
          return;
        }
        // Validate in arrival order and wait until headers are written, so
        // messages arriving during subscribe are never missed or written early.
        let pending = readyPromise;
        await subscriber.subscribe(_channels, (message) => {
          pending = pending.then(async () => {
            if (!headersWritten) {
              return;
            }
            let parsedMessage: unknown;
            try {
              parsedMessage = JSON.parse(message);
            } catch (error: any) {
              logger.error(error);
              return;
            }

            try {
              listener(await standardValidate(options.schema, parsedMessage));
            } catch (error: any) {
              if (error instanceof ValidationError) {
                logger.warn('event stream dropped invalid message', {
                  issues: error.issues,
                });
              } else {
                logger.error(error);
              }
            }
          });
        });
        if (isDisconnected()) {
          cleanup();
          return;
        }

        logger.info('event stream subscribe', { channels: _channels });

        const headers = {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'x-accel-buffering': 'no',
        };

        res.writeHead(200, headers);
        headersWritten = true;
        writeChunk(res, 'retry: 10000\n', state);
        resolveReady();

        heartbeat = setInterval(() => {
          try {
            /* v8 ignore next -- @preserve */
            if (!isDisconnected()) {
              writeChunk(res, 'event: heartbeat\ndata: ping\n\n', state);
            }
          } catch (error: any) {
            /* v8 ignore next -- @preserve */
            logger.error(error);
          }
        }, options.heartbeatInterval ?? 15000);
      } catch (error) {
        const disconnected = isDisconnected();
        cleanup();
        /* v8 ignore next -- @preserve */
        if (!disconnected) {
          next(error);
        }
      }
    };
  };

  /** Rejects with a ValidationError when the message does not match the schema. */
  const publish = async (
    channel: Channels,
    message: StandardSchemaV1.InferInput<Schema>,
  ) => {
    await standardValidate(options.schema, message);
    return backend.publish(channel, JSON.stringify(message));
  };

  const close = async () => {
    for (const closeSubscriber of subscribers) {
      closeSubscriber();
    }
    subscribers.clear();
  };

  return { sse, publish, close };
}

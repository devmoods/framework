import { createHash } from 'node:crypto';

import { config } from '@devmoods/config';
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
  subscribe: (
    channels: string[],
    listener: (message: string) => void,
  ) => Promise<void>;
  close: () => void | Promise<void>;
}

export interface EventStreamBackend {
  publish: (channel: string, message: string) => Promise<number>;
  createSubscriber: () => Promise<EventStreamSubscriber>;
}

export class RedisEventStreamBackend implements EventStreamBackend {
  redis: RedisClient;

  constructor(redis: RedisClient) {
    this.redis = redis;
  }

  publish(channel: string, message: string) {
    return this.redis.publish(channel, message);
  }

  async createSubscriber(): Promise<RedisClient> {
    const subscriber = this.redis.duplicate();
    /* v8 ignore next -- @preserve */
    subscriber.on('error', (error) => {
      logger.error(error);
    });
    await subscriber.connect();
    return subscriber;
  }
}

export class PostgresEventStreamBackend implements EventStreamBackend {
  postgres: Postgres;
  #listenersByChannel = new Map<string, Set<(message: string) => void>>();
  #client: Awaited<ReturnType<ReturnType<Postgres['getCurrentPool']>['connect']>> | null =
    null;
  #connectPromise: Promise<void> | null = null;
  #reconnectTimer: NodeJS.Timeout | null = null;
  #reconnectAttempts = 0;
  #channelPrefix = 'events_';
  #maxNotifyPayloadBytes = 7999;

  constructor(postgres: Postgres) {
    this.postgres = postgres;
  }

  async publish(channel: string, message: string) {
    const payloadBytes = Buffer.byteLength(message, 'utf8');
    if (payloadBytes > this.#maxNotifyPayloadBytes) {
      throw new Error(
        `Postgres NOTIFY payload too large (${payloadBytes} bytes). Max ${this.#maxNotifyPayloadBytes} bytes.`,
      );
    }

    await this.postgres.query('SELECT pg_notify($1, $2)', [
      this.#toPostgresChannel(channel),
      message,
    ]);
    return 0;
  }

  async createSubscriber(): Promise<EventStreamSubscriber> {
    const subscriptions = new Map<string, Set<(message: string) => void>>();
    let closed = false;

    return {
      subscribe: async (channels, listener) => {
        if (closed) {
          return;
        }

        const newChannels = new Set<string>();
        for (const channel of channels) {
          const postgresChannel = this.#toPostgresChannel(channel);

          let backendListeners = this.#listenersByChannel.get(postgresChannel);
          if (!backendListeners) {
            backendListeners = new Set();
            this.#listenersByChannel.set(postgresChannel, backendListeners);
            newChannels.add(postgresChannel);
          }
          backendListeners.add(listener);

          let subscriberListeners = subscriptions.get(postgresChannel);
          if (!subscriberListeners) {
            subscriberListeners = new Set();
            subscriptions.set(postgresChannel, subscriberListeners);
          }
          subscriberListeners.add(listener);
        }

        const wasConnected = this.#client !== null;
        await this.#ensureConnected();
        if (wasConnected) {
          await this.#listenChannels([...newChannels]);
        }
      },
      close: async () => {
        if (closed) {
          return;
        }
        closed = true;

        const removedChannels: string[] = [];
        for (const [channel, subscriberListeners] of subscriptions) {
          const backendListeners = this.#listenersByChannel.get(channel);
          if (!backendListeners) {
            continue;
          }

          for (const listener of subscriberListeners) {
            backendListeners.delete(listener);
          }

          if (backendListeners.size === 0) {
            this.#listenersByChannel.delete(channel);
            removedChannels.push(channel);
          }
        }

        subscriptions.clear();

        await this.#unlistenChannels(removedChannels);
        await this.#disconnectIfIdle();
      },
    };
  }

  #toPostgresChannel(channel: string) {
    // LISTEN/NOTIFY channels behave like SQL identifiers. Hashing keeps names valid
    // and bounded while still being deterministic across instances.
    const digest = createHash('sha1').update(channel).digest('hex');
    return `${this.#channelPrefix}${digest}`;
  }

  #onNotification = (event: { channel: string; payload?: string | null }) => {
    const listeners = this.#listenersByChannel.get(event.channel);
    if (!listeners || listeners.size === 0) {
      return;
    }

    const payload = event.payload ?? '';
    for (const listener of listeners) {
      try {
        listener(payload);
      } catch (error: any) {
        logger.error(error);
      }
    }
  };

  #onError = (error: Error) => {
    logger.error(error);
    this.#handleDisconnectedClient(error);
  };

  async #ensureConnected() {
    if (this.#client) {
      return;
    }

    if (this.#connectPromise) {
      await this.#connectPromise;
      return;
    }

    this.#connectPromise = this.#connect();
    try {
      await this.#connectPromise;
    } catch (error) {
      this.#scheduleReconnect();
      throw error;
    } finally {
      this.#connectPromise = null;
    }
  }

  async #connect() {
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }

    const client = await this.postgres.getCurrentPool().connect();
    client.on('notification', this.#onNotification);
    client.on('error', this.#onError);

    this.#client = client;
    this.#reconnectAttempts = 0;

    await this.#listenChannels([...this.#listenersByChannel.keys()], client);
  }

  async #listenChannels(
    channels: string[],
    client: Awaited<
      ReturnType<ReturnType<Postgres['getCurrentPool']>['connect']>
    > | null = this.#client,
  ) {
    if (!client || channels.length === 0) {
      return;
    }

    for (const channel of channels) {
      try {
        await client.query(`LISTEN ${escapePostgresIdentifier(channel)}`);
      } catch (error: any) {
        this.#handleDisconnectedClient(error, client);
        throw error;
      }
    }
  }

  async #unlistenChannels(channels: string[]) {
    const client = this.#client;
    if (!client || channels.length === 0) {
      return;
    }

    for (const channel of channels) {
      try {
        await client.query(`UNLISTEN ${escapePostgresIdentifier(channel)}`);
      } catch (error: any) {
        this.#handleDisconnectedClient(error, client);
        return;
      }
    }
  }

  async #disconnectIfIdle() {
    if (this.#listenersByChannel.size > 0) {
      return;
    }

    if (this.#connectPromise) {
      try {
        await this.#connectPromise;
      } catch {
        return;
      }
    }

    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }

    const client = this.#client;
    if (!client) {
      return;
    }

    this.#client = null;
    client.removeListener('notification', this.#onNotification);
    client.removeListener('error', this.#onError);

    try {
      await client.query('UNLISTEN *');
    } catch (error: any) {
      logger.error(error);
    } finally {
      client.release();
    }
  }

  #handleDisconnectedClient(
    error: unknown,
    disconnectedClient: Awaited<
      ReturnType<ReturnType<Postgres['getCurrentPool']>['connect']>
    > | null = this.#client,
  ) {
    if (!disconnectedClient || this.#client !== disconnectedClient) {
      return;
    }

    this.#releaseClient(disconnectedClient, error);
    this.#scheduleReconnect();
  }

  #releaseClient(
    client: Awaited<ReturnType<ReturnType<Postgres['getCurrentPool']>['connect']>>,
    error?: unknown,
  ) {
    if (this.#client === client) {
      this.#client = null;
    }

    client.removeListener('notification', this.#onNotification);
    client.removeListener('error', this.#onError);

    try {
      if (error instanceof Error) {
        client.release(error);
      } else {
        client.release();
      }
    } catch (releaseError: any) {
      logger.error(releaseError);
    }
  }

  #scheduleReconnect() {
    if (this.#listenersByChannel.size === 0 || this.#reconnectTimer) {
      return;
    }

    const delay = Math.min(30_000, 250 * 2 ** Math.min(this.#reconnectAttempts, 7));
    this.#reconnectAttempts += 1;

    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      void this.#ensureConnected().catch((error: any) => {
        logger.error(error);
        this.#scheduleReconnect();
      });
    }, delay);

    this.#reconnectTimer.unref?.();
  }
}

export class MemoryEventStreamBackend implements EventStreamBackend {
  #channels = new Map<string, Set<(message: string) => void>>();

  async createSubscriber(): Promise<EventStreamSubscriber> {
    const subscriptions = new Map<string, Set<(message: string) => void>>();
    let closed = false;

    return {
      subscribe: async (channels, listener) => {
        if (closed) {
          return;
        }

        for (const channel of channels) {
          let channelListeners = this.#channels.get(channel);
          if (!channelListeners) {
            channelListeners = new Set();
            this.#channels.set(channel, channelListeners);
          }
          channelListeners.add(listener);

          let subscriptionListeners = subscriptions.get(channel);
          if (!subscriptionListeners) {
            subscriptionListeners = new Set();
            subscriptions.set(channel, subscriptionListeners);
          }
          subscriptionListeners.add(listener);
        }
      },
      close: () => {
        if (closed) {
          return;
        }
        closed = true;

        for (const [channel, listeners] of subscriptions) {
          const channelListeners = this.#channels.get(channel);
          if (!channelListeners) {
            continue;
          }

          for (const listener of listeners) {
            channelListeners.delete(listener);
          }

          if (channelListeners.size === 0) {
            this.#channels.delete(channel);
          }
        }

        subscriptions.clear();
      },
    };
  }

  publish(channel: string, message: string) {
    const listeners = this.#channels.get(channel);
    if (!listeners || listeners.size === 0) {
      return Promise.resolve(0);
    }

    for (const listener of listeners) {
      try {
        listener(message);
      } catch (error: any) {
        logger.error(error);
      }
    }

    return Promise.resolve(listeners.size);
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
  const keyPrefix = `${config.REDIS_KEY_PREFIX}events:`;
  const withKeyPrefix = (key: string) => `${keyPrefix}${key}`;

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
      let heartbeat: NodeJS.Timeout | undefined;
      let store = requestContext.getStore();

      const safeCloseSubscriber = () => {
        if (!subscriber) {
          return;
        }

        const currentSubscriber = subscriber;
        subscriber = undefined;

        Promise.resolve(currentSubscriber.close()).catch((error: any) => {
          logger.error(error);
        });
      };

      try {
        subscriber = await backend.createSubscriber();

        heartbeat = setInterval(() => {
          try {
            /* v8 ignore next -- @preserve */
            if (!res.writableEnded) {
              writeChunk(res, 'event: heartbeat\n', state);
              writeChunk(res, 'data: ping\n\n', state);
            }
          } catch (error: any) {
            /* v8 ignore next -- @preserve */
            logger.error(error);
          }
        }, options.heartbeatInterval ?? 15000);

        const state: ClientState = {
          draining: false,
          queue: [],
          maxQueue: 1000,
        };

        store = requestContext.getStore();

        const listener = (value: unknown) => {
          try {
            requestContext.run(store!, () => {
              /* v8 ignore next -- @preserve */
              if (!res.writableEnded) {
                const id = getIdFromMessage?.(value);
                if (id) {
                  writeChunk(res, `id: ${id}\n`, state);
                }
                writeChunk(res, 'event: data\n', state);
                writeChunk(res, `data: ${JSON.stringify(value)}\n\n`, state);
              }
            });
          } catch (error: any) {
            /* v8 ignore next -- @preserve */
            logger.error(error);
          }
        };

        const _channels = await channels(req as any);
        await subscriber.subscribe(_channels.map(withKeyPrefix), (message) => {
          let parsedMessage: unknown | undefined;
          try {
            parsedMessage = JSON.parse(message);
          } catch (error: any) {
            /* v8 ignore next -- @preserve */
            logger.error(error);
          }

          /* v8 ignore next -- @preserve */
          if (parsedMessage) {
            listener(parsedMessage);
          }
        });

        logger.info('event stream subscribe', { channels: _channels });

        const headers = {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'x-accel-buffering': 'no',
        };

        res.writeHead(200, headers);
        writeChunk(res, 'retry: 10000\n', state);

        let closed = false;
        const close = () => {
          if (closed) {
            return;
          }
          closed = true;
          requestContext.run(store!, () => {
            logger.info('event stream close');
            if (heartbeat) {
              clearInterval(heartbeat);
              heartbeat = undefined;
            }
            safeCloseSubscriber();
          });
        };

        const gracefulClose = () => {
          /* v8 ignore next -- @preserve */
          if (closed) {
            return;
          }

          /* v8 ignore next -- @preserve */
          if (!res.writableEnded) {
            writeChunk(res, 'event: close\n', state);
            writeChunk(res, 'data: shutdown\n\n', state);
            res.end();
          }

          close();
        };

        subscribers.add(gracefulClose);

        const cleanup = () => {
          subscribers.delete(gracefulClose);
          close();
        };

        res.on('close', cleanup);
        res.on('finish', cleanup);
        req.on('aborted', cleanup);
        req.socket.on('error', cleanup);
      } catch (error) {
        if (heartbeat) {
          clearInterval(heartbeat);
          heartbeat = undefined;
        }
        safeCloseSubscriber();
        /* v8 ignore next -- @preserve */
        next(error);
      }
    };
  };

  const publish = (
    channel: Channels,
    message: StandardSchemaV1.InferOutput<Schema>,
  ) => {
    return backend.publish(withKeyPrefix(channel), JSON.stringify(message));
  };

  const close = async () => {
    for (const closeSubscriber of subscribers) {
      closeSubscriber();
    }
    subscribers.clear();
  };

  return { sse, publish, close };
}

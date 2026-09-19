import { config } from '@devmoods/config';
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
  close: () => void;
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
      let subscriberClosed = false;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let closed = false;

      const state: ClientState = {
        draining: false,
        queue: [],
        maxQueue: 1000,
      };

      const store = requestContext.getStore();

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
        requestContext.run(store!, () => {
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
        req.socket.off('error', cleanup);
        subscribers.delete(gracefulClose);
        close();
      };

      const isDisconnected = () =>
        closed || req.aborted || res.destroyed || res.writableEnded;

      subscribers.add(gracefulClose);
      res.on('close', cleanup);
      res.on('finish', cleanup);
      req.on('aborted', cleanup);
      req.socket.on('error', cleanup);

      try {
        subscriber = await backend.createSubscriber();
        if (isDisconnected()) {
          cleanup();
          return;
        }

        heartbeat = setInterval(() => {
          try {
            /* v8 ignore next -- @preserve */
            if (!res.writableEnded) {
              writeChunk(res, 'event: heartbeat\ndata: ping\n\n', state);
            }
          } catch (error: any) {
            /* v8 ignore next -- @preserve */
            logger.error(error);
          }
        }, options.heartbeatInterval ?? 15000);

        const listener = (value: unknown) => {
          try {
            requestContext.run(store!, () => {
              /* v8 ignore next -- @preserve */
              if (!res.writableEnded) {
                const id = getIdFromMessage?.(value);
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
        writeChunk(res, 'retry: 10000\n', state);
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

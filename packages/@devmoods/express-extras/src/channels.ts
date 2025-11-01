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
      try {
        const subscriber = await backend.createSubscriber();

        const heartbeat = setInterval(() => {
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

        const store = requestContext.getStore();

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
            clearInterval(heartbeat);
            subscriber.close();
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

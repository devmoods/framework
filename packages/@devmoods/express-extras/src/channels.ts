import { config } from '@devmoods/config';
import { type StandardSchemaV1 } from '@standard-schema/spec';
import { type Request, type Response } from 'express';

import { requestContext } from './context.js';
import { getLogger } from './logger.js';
import { type RedisClient } from './redis.js';
import { type ExtractParams, type TypedRequestHandler } from './router.js';

const logger = getLogger();

const defaultGetIdFromMessage: EventStreamSseOptions<StandardSchemaV1>['getIdFromMessage'] =
  (message: unknown) => {
    if (typeof message === 'object' && message !== null && 'id' in message) {
      return `${message.id}`;
    }
    return undefined;
  };

interface ClientState {
  draining: boolean;
  queue: string[];
  maxQueue: number;
}

function writeChunk(res: Response, chunk: string, state: ClientState) {
  // If we're already draining, just enqueue.
  if (state.draining) {
    if (state.queue.length >= state.maxQueue) {
      // Drop the oldest chunk to keep memory bounded.
      state.queue.shift();
    }
    state.queue.push(chunk);
    return;
  }

  if (res.write(chunk)) {
    return;
  }

  // Buffer is full — start draining
  state.draining = true;

  const flush = () => {
    while (state.queue.length) {
      const next = state.queue.shift()!;
      if (!res.write(next)) {
        state.draining = true;
        res.once('drain', flush);
        return;
      }
    }
    state.draining = false;
  };

  res.once('drain', flush);
}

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
    /* c8 ignore next 3 */
    subscriber.on('error', (error) => {
      logger.error(error);
    });
    await subscriber.connect();
    return subscriber;
  }
}

export function createEventStream<
  Channels extends string,
  Schema extends StandardSchemaV1,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
>(backend: EventStreamBackend, schema: Schema) {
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
            if (!res.writableEnded) {
              writeChunk(res, 'event: heartbeat\n', state);
              writeChunk(res, 'data: ping\n\n', state);
            }
          } catch (error: any) {
            logger.error(error);
          }
        }, 15000);

        const state: ClientState = {
          draining: false,
          queue: [],
          maxQueue: 1000,
        };

        const store = requestContext.getStore();

        const listener = (value: unknown) => {
          try {
            requestContext.run(store!, () => {
              if (!res.writableEnded) {
                const id = getIdFromMessage?.(value);
                if (id) {
                  writeChunk(res, `id: ${id}\n`, state);
                }
                writeChunk(res, 'event: data\n', state);
                writeChunk(res, `data: ${JSON.stringify(value)}\n\n`, state);
              }
            });
            /* c8 ignore next 3 */
          } catch (error: any) {
            logger.error(error);
          }
        };

        const _channels = await channels(req as any);
        await subscriber.subscribe(_channels.map(withKeyPrefix), (message) => {
          let parsedMessage: unknown | undefined;
          try {
            parsedMessage = JSON.parse(message);
            /* c8 ignore next 3 */
          } catch (error: any) {
            logger.error(error);
          }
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
          if (closed) {
            return;
          }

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
        /* c8 ignore next 3 */
      } catch (error) {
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

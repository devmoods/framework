import { type Request } from 'express';

import { config } from './config.js';
import { requestContext } from './context.js';
import { getLogger } from './logger.js';
import { type RedisClient } from './redis.js';
import { type ExtractParams, type TypedRequestHandler } from './router.js';

const logger = getLogger();

export interface EventStreamSseOptions {
  channels: (req: Request) => string[] | Promise<string[]>;
  getIdFromMessage?: (message: unknown) => string | undefined;
}

const defaultGetIdFromMessage: EventStreamSseOptions['getIdFromMessage'] = (
  message: unknown,
) => {
  if (typeof message === 'object' && message !== null && 'id' in message) {
    return `${message.id}`;
  }
  return undefined;
};

export function createEventStream<Channels extends string>(redis: RedisClient) {
  const keyPrefix = `${config.value.REDIS_KEY_PREFIX}events:`;
  const withKeyPrefix = (key: string) => `${keyPrefix}${key}`;

  const subscribers = new Set<() => void>();

  const sse = <Path extends string>({
    channels,
    getIdFromMessage = defaultGetIdFromMessage,
  }: EventStreamSseOptions): TypedRequestHandler<
    ExtractParams<Path>,
    any,
    any,
    any
  > => {
    return async (req, res, next) => {
      try {
        const subscriber = redis.duplicate();
        subscriber.on('error', (error) => {
          logger.error(error);
        });
        await subscriber.connect();

        const heartbeat = setInterval(() => {
          try {
            if (!res.writableEnded) {
              res.write('event: heartbeat\n');
              res.write('data: ping\n\n');
            }
          } catch (error: any) {
            logger.error(error);
          }
        }, 15000);

        const store = requestContext.getStore();

        const listener = (value: unknown) => {
          try {
            requestContext.run(store!, () => {
              if (!res.writableEnded) {
                const id = getIdFromMessage?.(value);
                if (id) {
                  res.write(`id: ${id}\n`);
                }
                res.write('event: data\n');
                res.write(`data: ${JSON.stringify(value)}\n\n`);
              }
            });
          } catch (error: any) {
            logger.error(error);
          }
        };

        const _channels = await channels(req as any);
        await subscriber.subscribe(_channels.map(withKeyPrefix), (message) => {
          let parsedMessage: unknown | undefined;
          try {
            parsedMessage = JSON.parse(message);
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
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'x-accel-buffering': 'no',
        };

        res.writeHead(200, headers);
        res.write('retry: 10000\n');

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
            res.write('event: close\n');
            res.write('data: shutdown\n\n');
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
        req.socket.on('error', cleanup);
      } catch (error) {
        next(error);
      }
    };
  };

  const publish = (channel: Channels, message: unknown) => {
    return redis.publish(withKeyPrefix(channel), JSON.stringify(message));
  };

  const close = async () => {
    for (const closeSubscriber of subscribers) {
      closeSubscriber();
    }
    subscribers.clear();
  };

  return { sse, publish, close };
}

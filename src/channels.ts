import { type Request } from 'express';

import { config } from './config.js';
import { requestContext } from './context.js';
import { getLogger } from './logger.js';
import { type RedisClient } from './redis.js';
import { type ExtractParams, type TypedRequestHandler } from './router.js';

const logger = getLogger();

export function createEventStream<Channels extends string>(redis: RedisClient) {
  const keyPrefix = `${config.value.REDIS_KEY_PREFIX}events:`;
  const withKeyPrefix = (key: string) => `${keyPrefix}${key}`;

  const sse = <Path extends string>({
    channels,
  }: {
    channels: (req: Request) => string[] | Promise<string[]>;
  }): TypedRequestHandler<ExtractParams<Path>, any, any, any> => {
    return async (req, res, next) => {
      try {
        const headers = {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        };

        res.writeHead(200, headers);
        res.write('retry: 15000\n');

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
                res.write('event: data\n');
                res.write(`data: ${JSON.stringify(value)}\n\n`);
              }
            });
          } catch (error: any) {
            logger.error(error);
          }
        };

        const subscriber = redis.duplicate();
        await subscriber.connect();

        const _channels = await channels(req as any);
        await subscriber.subscribe(_channels.map(withKeyPrefix), (message) => {
          listener(JSON.parse(message));
        });

        logger.info('event stream subscribe', { channels: _channels });

        res.on('close', () => {
          requestContext.run(store!, () => {
            logger.info('event stream close');
            clearInterval(heartbeat);
            subscriber.quit();
            res.end();
          });
        });
      } catch (error) {
        next(error);
      }
    };
  };

  const publish = (channel: Channels, message: unknown) => {
    return redis.publish(withKeyPrefix(channel), JSON.stringify(message));
  };

  return { sse, publish };
}

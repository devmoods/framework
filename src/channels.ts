import { type Request, type RequestHandler } from 'express';

import { config } from './config.js';
import { requestContext } from './context.js';
import { getLogger } from './logger.js';
import { type RedisClient } from './redis.js';

const logger = getLogger();

export function createEventStream<Channels extends string>(redis: RedisClient) {
  const keyPrefix = `${config.value.REDIS_KEY_PREFIX}events:`;
  const withKeyPrefix = (key: string) => `${keyPrefix}${key}`;

  const sse = ({
    channels,
  }: {
    channels: (req: Request) => string[] | Promise<string[]>;
  }): RequestHandler => {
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

        const _channels = await channels(req);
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

        next();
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

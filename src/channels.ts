import { type Request } from 'express';

import { requestContext } from './context.js';
import { getLogger } from './logger.js';
import { route } from './middleware.js';
import { type RedisClient } from './redis.js';

const logger = getLogger();

export function createEventStream<Channels extends string>(redis: RedisClient) {
  const keyPrefix = (key: string) => `events:${key}`;

  const sse = ({
    channels,
  }: {
    channels: (req: Request) => string[] | Promise<string[]>;
  }) => {
    return route(async (req, res) => {
      const headers = {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      };

      res.writeHead(200, headers);
      res.write('retry: 15000\n');
      res.write('data: Hello, world!\n\n');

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
      await subscriber.subscribe(_channels.map(keyPrefix), (message) => {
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
    });
  };

  const publish = (channel: Channels, message: unknown) => {
    return redis.publish(keyPrefix(channel), JSON.stringify(message));
  };

  return { sse, publish };
}

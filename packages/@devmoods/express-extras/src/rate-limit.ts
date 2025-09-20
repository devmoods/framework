import { config } from '@devmoods/typed-config';
import { type RequestHandler, type Request } from 'express';

import { makeError } from './errors.js';
import { type RedisClient } from './redis.js';

export interface RateLimitOptions {
  /**
   * Maximum number of requests allowed within the window
   * @default 100
   */
  max?: number;

  /**
   * Time window in seconds
   * @default 60
   */
  windowSizeInSeconds?: number;

  /**
   * Function to generate a key for rate limiting
   * @default IP-based rate limiting
   */
  getKey?: (req: Request) => string;
}

export function rateLimit(
  redis: RedisClient,
  {
    max = 100,
    windowSizeInSeconds = 60,
    getKey = (req) => req.ip || 'unknown',
  }: RateLimitOptions = {},
) {
  const handler: RequestHandler & {
    clear: (key: string) => Promise<void>;
  } = async (req, res, next) => {
    try {
      const key = `${config.REDIS_KEY_PREFIX}rate-limit:${getKey(req)}`;

      // Use Redis to track requests
      const currentCount = await redis.get(key);
      const count = currentCount ? parseInt(currentCount, 10) : 0;

      // Set headers for rate limiting info
      res.setHeader('X-RateLimit-Limit', max.toString());
      res.setHeader(
        'X-RateLimit-Remaining',
        Math.max(0, max - count - 1).toString(),
      );

      if (count >= max) {
        throw makeError(429, 'Rate limit exceeded');
      }

      if (count === 0) {
        await redis.set(key, '1', { EX: windowSizeInSeconds });
      } else {
        await redis.incr(key);
      }

      next();
    } catch (error) {
      next(error);
    }
  };

  const clear = async (key: string) => {
    await redis.del(`rate-limit:${key}`);
  };

  handler.clear = clear;

  return handler;
}

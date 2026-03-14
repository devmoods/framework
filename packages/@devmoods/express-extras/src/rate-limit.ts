import { config } from '@devmoods/config';
import { type RequestHandler, type Request } from 'express';

import { makeError } from './errors.js';
import { type RedisClient } from './redis.js';

export interface RateLimitMiddleware extends RequestHandler {
  /**
   * Clear the rate limit for a specific key
   */
  clear: (key: string) => Promise<void>;

  /**
   * Clear all rate limits
   */
  clearAll: () => Promise<number>;
}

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

/**
 * Returns a middleware for rate limiting requests.
 */
export function rateLimit(
  redis: RedisClient,
  {
    max = 100,
    windowSizeInSeconds = 60,
    /* v8 ignore start -- @preserve */
    getKey = (req) => req.ip || 'unknown',
    /* v8 ignore end -- @preserve */
  }: RateLimitOptions = {},
): RateLimitMiddleware {
  const keyPrefix = `${config.REDIS_KEY_PREFIX}rate-limit:`;

  const middleware: RateLimitMiddleware = async (req, res, next) => {
    try {
      const key = `${keyPrefix}${getKey(req)}`;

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
    await redis.del(`${keyPrefix}${key}`);
  };

  const clearAll = async () => {
    let cursor = '0';
    let deletedCount = 0;
    const pattern = `${config.REDIS_KEY_PREFIX}rate-limit:*`;

    do {
      // Use SCAN instead of KEYS - non-blocking iteration
      const result = await redis.scan(cursor, {
        MATCH: pattern,
        COUNT: 100, // Process in batches of 100
      });

      cursor = result.cursor;
      const keys = result.keys;

      /* v8 ignore next -- @preserve */
      if (keys.length > 0) {
        // Use UNLINK instead of DEL - asynchronous deletion
        await redis.unlink(keys);
        deletedCount += keys.length;
      }
    } while (cursor !== '0');

    return deletedCount;
  };

  middleware.clear = clear;
  middleware.clearAll = clearAll;

  return middleware;
}

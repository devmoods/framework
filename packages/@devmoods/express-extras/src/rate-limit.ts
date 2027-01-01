import { config } from '@devmoods/config';

import { makeError } from './errors.js';
import { type Request, type RequestHandler } from './http/types.js';
import { defineLuaScript, runLuaScript, type RedisClient } from './redis.js';

// Redis executes this entire decision atomically, including key expiration.
// Rejected requests neither increment the counter nor extend the window.
const consumeScript = defineLuaScript(`
local count = tonumber(redis.call('GET', KEYS[1]) or '0')
local ttl = redis.call('PTTL', KEYS[1])
local window = tonumber(ARGV[2])

if ttl == -2 then
  redis.call('SET', KEYS[1], '1', 'PX', ARGV[2])
  return {1, 1, window}
end

-- Repair counters that have lost their expiry without resetting their usage.
if ttl == -1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
  ttl = window
end

if count >= tonumber(ARGV[1]) then
  return {0, count, ttl}
end

count = redis.call('INCR', KEYS[1])
return {1, count, ttl}
`);

export interface RateLimitMiddleware extends RequestHandler {
  /**
   * Clear the rate limit for a specific key
   */
  clear: (key: string) => Promise<void>;

  /**
   * Clear this namespace's rate limits and return the number actually deleted.
   * Not atomic with concurrent requests: quiesce traffic for a complete reset.
   */
  clearAll: () => Promise<number>;
}

export interface RateLimitOptions {
  /**
   * Stable, nonempty policy name. Use the same namespace and options on all
   * workers sharing a quota, and different namespaces for independent policies.
   */
  namespace: string;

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
 * Fixed-window rate limiting shared across workers through Redis.
 * The window starts on the first accepted request. Redis errors go to next(error)
 * without admitting the request. Requires permission to execute Redis scripts.
 */
export function rateLimit(
  redis: RedisClient,
  {
    namespace,
    max = 100,
    windowSizeInSeconds = 60,
    getKey = (req) => req.ip || 'unknown',
  }: RateLimitOptions,
): RateLimitMiddleware {
  if (typeof namespace !== 'string' || namespace.trim().length === 0) {
    throw new TypeError('namespace must be a nonempty string');
  }
  if (!Number.isSafeInteger(max) || max <= 0) {
    throw new RangeError('max must be a positive safe integer');
  }
  const windowMs = windowSizeInSeconds * 1000;
  if (
    !Number.isSafeInteger(windowSizeInSeconds) ||
    windowSizeInSeconds <= 0 ||
    !Number.isSafeInteger(windowMs)
  ) {
    throw new RangeError(
      'windowSizeInSeconds must be a positive integer representable safely in milliseconds',
    );
  }
  const keyPrefix = `${config.REDIS_KEY_PREFIX}rate-limit:v2:${encodeURIComponent(namespace)}:`;

  const middleware: RateLimitMiddleware = async (req, res, next) => {
    try {
      const key = `${keyPrefix}${getKey(req)}`;

      const [allowed, count, ttlMs] = (await runLuaScript(
        redis,
        consumeScript,
        {
          keys: [key],
          arguments: [String(max), String(windowMs)],
        },
      )) as [number, number, number];

      // Set headers for rate limiting info
      res.setHeader('X-RateLimit-Limit', max.toString());
      res.setHeader(
        'X-RateLimit-Remaining',
        Math.max(0, max - count).toString(),
      );

      if (!allowed) {
        res.setHeader(
          'Retry-After',
          Math.max(1, Math.ceil(ttlMs / 1000)).toString(),
        );
        throw makeError(429, 'Rate limit exceeded');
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
    // Escape Redis glob metacharacters in both the app prefix and namespace.
    const pattern = `${keyPrefix.replace(/[\\*?[\]]/g, '\\$&')}*`;

    do {
      // Use SCAN instead of KEYS - non-blocking iteration
      const result = await redis.scan(cursor, {
        MATCH: pattern,
        // SCAN reads all keys in the database, not only ours. Each round trip
        // reads about COUNT of them.
        COUNT: 1000,
      });

      cursor = result.cursor;
      const keys = result.keys;

      if (keys.length > 0) {
        // Use UNLINK instead of DEL - asynchronous deletion
        deletedCount += await redis.unlink(keys);
      }
    } while (cursor !== '0');

    return deletedCount;
  };

  middleware.clear = clear;
  middleware.clearAll = clearAll;

  return middleware;
}

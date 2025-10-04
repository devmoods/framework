import { config } from '@devmoods/config';
import { type RequestHandler, type Request } from 'express';
import { randomUUID } from 'node:crypto';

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

/**
 * Production-grade sliding window rate limiter middleware for Express.
 *
 * Implementation details:
 * - Uses a Redis Sorted Set per key to store request timestamps (in ms)
 * - A single Lua script performs: prune old entries, check count, add current
 *   timestamp, and set TTL; this guarantees atomicity under concurrency
 * - TTL is set to the window size to ensure keys do not persist indefinitely
 * - Returns standard headers: `X-RateLimit-Limit` and `X-RateLimit-Remaining`
 *
 * Sliding vs Fixed window:
 * - Sliding window gives smoother limiting with less burstiness across
 *   boundary edges compared to fixed window, at the cost of higher write
 *   amplification (one ZADD per request) and slightly higher memory usage
 *   due to storing individual timestamps for the active window.
 * - Fixed window is cheaper (single counter with TTL) but susceptible to
 *   burst traffic around window boundaries (the "double spend" problem).
 */
export function rateLimit(
  redis: RedisClient,
  {
    max = 100,
    windowSizeInSeconds = 60,
    getKey = (req) => req.ip || 'unknown',
  }: RateLimitOptions = {},
) {
  const keyPrefix = `${config.REDIS_KEY_PREFIX}rate-limit:`;
  const windowSizeInMs = windowSizeInSeconds * 1000;

  // Lua script implements an atomic sliding window limiter using a sorted set.
  // Uses Redis server time to avoid client clock skew.
  // Returns: { allowed: 0|1, countAfter: number, resetMs: number }
  const slidingWindowLua = `
local key = KEYS[1]
local window = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local member = ARGV[3]

-- use Redis server time
local time = redis.call('TIME')
local now = (tonumber(time[1]) * 1000) + math.floor(tonumber(time[2]) / 1000)

-- prune old entries
local cutoff = now - window
redis.call('ZREMRANGEBYSCORE', key, 0, cutoff)

local count = redis.call('ZCARD', key)
if count >= limit then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local resetMs = 0
  if oldest[2] then
    resetMs = math.max(0, (tonumber(oldest[2]) + window) - now)
  end
  -- ensure key eventually expires even if no new requests come in
  if resetMs > 0 then
    redis.call('PEXPIRE', key, resetMs)
  else
    redis.call('PEXPIRE', key, window)
  end
  return {0, count, resetMs}
end

redis.call('ZADD', key, now, member)
local newCount = count + 1
local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
local resetMs = 0
if oldest[2] then
  resetMs = math.max(0, (tonumber(oldest[2]) + window) - now)
end
redis.call('PEXPIRE', key, window)
return {1, newCount, resetMs}
`;

  // Cache the script SHA per middleware instance to avoid sending the script
  // on every request. Fall back to EVAL on NOSCRIPT errors.
  let luaSha: string | null = null;
  let loadingLua: Promise<string> | null = null;

  async function evalLimiter(
    key: string,
    windowMs: number,
    limit: number,
    member: string,
  ): Promise<[number, number, number]> {
    const args = [String(windowMs), String(limit), member] as string[];
    try {
      if (luaSha) {
        return (await redis.evalSha(luaSha, {
          keys: [key],
          arguments: args,
        })) as unknown as [number, number, number];
      }

      if (!loadingLua) {
        loadingLua = redis
          .scriptLoad(slidingWindowLua)
          .then((sha) => {
            luaSha = sha;
            return sha;
          })
          .finally(() => {
            loadingLua = null;
          });
      }
      const sha = await loadingLua;
      return (await redis.evalSha(sha, {
        keys: [key],
        arguments: args,
      })) as unknown as [number, number, number];
    } catch (error: any) {
      // Fallback in case of NOSCRIPT or environments that block SCRIPT LOAD
      return (await redis.eval(slidingWindowLua, {
        keys: [key],
        arguments: args,
      })) as unknown as [number, number, number];
    }
  }

  const handler: RequestHandler & {
    clear: (key: string) => Promise<void>;
    clearAll: () => Promise<number>;
  } = async (req, res, next) => {
    try {
      const key = `${keyPrefix}${getKey(req)}`;
      const member = `${Date.now()}-${randomUUID()}`;

      // Atomic sliding-window check + add using cached Lua script
      let result: [number, number, number];
      try {
        result = await evalLimiter(key, windowSizeInMs, max, member);
      } catch (e: any) {
        // Backward-compat: if an old fixed-window string key exists, reset it
        if (typeof e?.message === 'string' && e.message.includes('WRONGTYPE')) {
          await redis.del(key);
          result = await evalLimiter(key, windowSizeInMs, max, member);
        } else {
          throw e;
        }
      }

      const allowed = Number(result?.[0] ?? 0) === 1;
      const usedAfter = Number(result?.[1] ?? 0);
      const resetMs = Number(result?.[2] ?? 0);

      // Set headers for rate limiting info
      res.setHeader('X-RateLimit-Limit', max.toString());
      res.setHeader(
        'X-RateLimit-Remaining',
        Math.max(0, max - usedAfter).toString(),
      );
      // Approximate seconds until the window resets for this key
      if (Number.isFinite(resetMs)) {
        res.setHeader('X-RateLimit-Reset', Math.ceil(resetMs / 1000).toString());
      }

      if (!allowed) {
        if (Number.isFinite(resetMs)) {
          res.setHeader('Retry-After', Math.ceil(resetMs / 1000).toString());
        }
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
    const pattern = `${config.REDIS_KEY_PREFIX}rate-limit:*`;

    do {
      // Use SCAN instead of KEYS - non-blocking iteration
      const result = await redis.scan(cursor, {
        MATCH: pattern,
        COUNT: 100, // Process in batches of 100
      });

      cursor = result.cursor;
      const keys = result.keys;

      if (keys.length > 0) {
        // Use UNLINK instead of DEL - asynchronous deletion
        await redis.unlink(keys);
        deletedCount += keys.length;
      }
    } while (cursor !== '0');

    return deletedCount;
  };

  handler.clear = clear;
  handler.clearAll = clearAll;

  return handler;
}

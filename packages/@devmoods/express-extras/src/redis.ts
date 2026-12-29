import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

import type * as redis from 'redis';

import { config } from '@devmoods/config';
import { TimeoutError, withTimeout } from '@devmoods/fetch';

// createRedis() is synchronous. Load the client and its commands on first use.
let redisModule: typeof redis;

export interface RedisOptions {
  url?: string;
  onError?: (error: Error) => void;
  /**
   * Reject a command when Redis has not answered after this many ms, also when
   * it was sent. Without it, a command waits for good when Redis is connected
   * but stalls. The command may still have run in Redis. `close()` does not
   * time out. Blocking commands (`BLPOP` and so on) do not time out after they
   * are sent.
   */
  commandTimeoutMs?: number;
}

export type RedisClient = ReturnType<typeof createRedis>;

export function createRedis({
  url = config.REDIS_URL,
  onError,
  commandTimeoutMs,
}: RedisOptions = {}) {
  if (
    commandTimeoutMs !== undefined &&
    (!Number.isFinite(commandTimeoutMs) || commandTimeoutMs <= 0)
  ) {
    throw new RangeError('commandTimeoutMs must be a positive finite number');
  }

  redisModule ??= createRequire(import.meta.url)('redis');
  const client = redisModule.createClient({
    url,
    commandOptions:
      commandTimeoutMs === undefined
        ? undefined
        : { timeout: commandTimeoutMs, rejectInFlight: true },
  });
  // Always attach a listener even if
  // onError is not provided.
  client.on('error', (error) => {
    onError?.(error);
  });

  return client;
}

/**
 * `client.connect()` retries forever and takes no signal. This gives up and
 * closes the client after `timeoutMs`, so a bad Redis fails startup right away.
 * Then it rejects with a `TimeoutError` that says Redis did not connect.
 */
export async function connectRedis(
  client: RedisClient,
  { timeoutMs = 5000 }: { timeoutMs?: number } = {},
) {
  try {
    await connectWithTimeout(client, timeoutMs);
  } catch (error) {
    // Not the URL: it can hold a password.
    if (error instanceof TimeoutError) {
      throw new TimeoutError(`Redis did not connect in ${timeoutMs} ms`);
    }
    throw error;
  }
}

async function connectWithTimeout(client: RedisClient, timeoutMs: number) {
  await withTimeout(
    (signal) =>
      new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          try {
            client.destroy();
          } catch {
            // Ensure the connect timeout rejection always fires even if destroy throws.
          }
          reject(signal.reason);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        client
          .connect()
          .then(() => resolve(), reject)
          .finally(() => {
            signal.removeEventListener('abort', onAbort);
          });
      }),
    timeoutMs,
  );
}

/**
 * `client.close()` waits for the commands that are sent, without a limit. This
 * closes the client, or destroys it when Redis has not answered after
 * `timeoutMs`. Resolves with `false` when it had to destroy the client. A client
 * that is not open is left alone.
 */
export async function closeRedis(
  client: RedisClient,
  { timeoutMs = 5000 }: { timeoutMs?: number } = {},
): Promise<boolean> {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new RangeError('timeoutMs must be a non-negative finite number');
  }
  if (!client.isOpen) {
    return true;
  }
  let timer: NodeJS.Timeout | undefined;
  let closed: boolean;
  try {
    closed = await Promise.race([
      client.close().then(() => true),
      new Promise<false>((resolve) => {
        // A longer timer than this fires at once.
        timer = setTimeout(
          () => resolve(false),
          Math.min(timeoutMs, 2 ** 31 - 1),
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
  if (!closed) {
    client.destroy();
  }
  return closed;
}

export interface LuaScript {
  source: string;
  sha1: string;
}

/** A Lua script with its SHA1, so `runLuaScript()` can send `EVALSHA`. */
export function defineLuaScript(source: string): LuaScript {
  return { source, sha1: createHash('sha1').update(source).digest('hex') };
}

/**
 * Runs the script with `EVALSHA`, so Redis does not get the source each time.
 * When Redis does not have it (`NOSCRIPT`, for example after a restart), it
 * sends the source once with `EVAL`, and Redis keeps it.
 */
export async function runLuaScript(
  redis: RedisClient,
  script: LuaScript,
  options: { keys?: string[]; arguments?: string[] },
): Promise<unknown> {
  try {
    return await redis.evalSha(script.sha1, options);
  } catch (error) {
    // Not `instanceof ErrorReply`: the client can come from another copy of
    // the redis package.
    if (error instanceof Error && error.message.startsWith('NOSCRIPT')) {
      return redis.eval(script.source, options);
    }
    throw error;
  }
}

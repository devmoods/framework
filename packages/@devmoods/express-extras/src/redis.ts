import { config } from '@devmoods/config';
import { withTimeout } from '@devmoods/fetch';
import { createClient } from 'redis';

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

  const client = createClient({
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
 */
export async function connectRedis(
  client: RedisClient,
  { timeoutMs = 5000 }: { timeoutMs?: number } = {},
) {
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

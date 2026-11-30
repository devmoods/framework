import { withTimeout, TimeoutError, delay } from '@devmoods/fetch';

export { withTimeout, TimeoutError, delay };

export function readEnv(key: string): string | undefined;
export function readEnv(key: string, defaultValue: string): string;
export function readEnv(
  key: string,
  defaultValue?: string,
): string | undefined {
  const value = process.env[key];
  return value ?? defaultValue;
}

readEnv.number = readEnvNumber;
readEnv.boolean = readEnvBoolean;

function readEnvNumber(key: string, defaultValue: number): number {
  const str = readEnv(key);
  if (str == null || str.trim() === '') {
    return defaultValue;
  }
  const value = Number(str);
  if (!Number.isFinite(value)) {
    throw new Error(`Expected finite number for env ${key}, got "${str}"`);
  }
  return value;
}

function readEnvBoolean(key: string, defaultValue: boolean): boolean {
  return ['true', '1', 't'].includes(
    readEnv(key, `${defaultValue}`).toLowerCase(),
  );
}

/** The largest delay `setTimeout` takes. A larger one fires after 1 ms. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Rejects with a `TimeoutError` when `task` is not done in `ms` milliseconds.
 * The task itself goes on, since there is no way to stop it.
 *
 * Use it for work that takes no `AbortSignal`, like `redis.close()` or
 * `worker.stop()`. `redis.close()` waits for good when Redis is connected but
 * does not answer (`commandTimeoutMs` does not cover it). When the task takes a
 * signal, use `withTimeout` instead, so it can stop.
 *
 * @example
 * await withDeadline(() => redis.close(), 5000).catch(() => redis.destroy());
 */
export async function withDeadline<T>(
  task: () => Promise<T>,
  ms: number,
): Promise<T> {
  if (!(ms >= 0 && ms <= MAX_TIMEOUT_MS)) {
    throw new RangeError(
      `withDeadline() needs ms from 0 to ${MAX_TIMEOUT_MS}, got ${ms}`,
    );
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new TimeoutError(`Not done in ${ms} ms`)),
          ms,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

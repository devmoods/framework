/**
 * Rejects when the task is not done in time. The task itself goes on.
 *
 * `withTimeout` from @devmoods/fetch only tells the task by a signal, and
 * `redis.close()` or `worker.stop()` do not take one. `redis.close()` waits for
 * good when Redis is connected but does not answer (`commandTimeoutMs` does not
 * cover it).
 */
export async function withDeadline<T>(
  task: () => Promise<T>,
  ms: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Not done in ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

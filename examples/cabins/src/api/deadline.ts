/**
 * Rejects when the task is not done in time. The task itself goes on.
 *
 * `withTimeout` from @devmoods/fetch only tells the task by a signal, and Redis
 * commands do not take one. They wait for the connection to come back.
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

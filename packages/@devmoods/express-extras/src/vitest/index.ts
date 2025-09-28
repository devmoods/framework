import { type TestFunction } from 'vitest';

export * from './matchers.js';
export * from './testClient.js';

class RollbackError extends Error {}

export function createTransactionWrapper(wrapped: {
  transaction: <T>(fn: () => Promise<T> | T) => Promise<T> | T;
}) {
  const wrapTransaction = <T>(run: TestFunction<T>): TestFunction<T> => {
    return async (context) => {
      try {
        await wrapped.transaction(async () => {
          await run(context);
          throw new RollbackError();
          /* c8 ignore next 1 */
        });
      } catch (error) {
        if (error instanceof RollbackError) {
          return;
        }
        throw error;
      }
    };
  };

  return wrapTransaction;
}

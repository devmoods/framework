import { type TestFunction } from 'vitest';

import { postgres } from '../api/setup.js';

class RollbackError extends Error {}

export const wrapTransaction = <T>(run: TestFunction<T>): TestFunction<T> => {
  return async (context) => {
    try {
      await postgres.transaction(async () => {
        await run(context);
        throw new RollbackError();
      });
    } catch (error) {
      if (error instanceof RollbackError) {
        return;
      }
      throw error;
    }
  };
};

import * as crypto from 'node:crypto';

import { inject, type TestFunction } from 'vitest';

import { createPostgres } from '../postgres.js';

export async function createTestPostgres() {
  const baseUrl = inject('connectionString');

  const setup = createPostgres({
    url: new URL(`/postgres`, baseUrl).toString(),
  });

  const templateDbName = new URL(baseUrl).pathname.slice(1);
  const dbName = `test_${crypto.randomBytes(8).toString('hex')}`;

  await setup.query(`CREATE DATABASE ${dbName} TEMPLATE ${templateDbName}`);
  const connectionString = new URL(`/${dbName}`, baseUrl).toString();

  return {
    connectionString,
    destroy: async () => {
      await setup.query(`DROP DATABASE IF EXISTS ${dbName}`);
    },
  };
}

export const withIsolatedDb = (postgres: ReturnType<typeof createPostgres>) => {
  const wrap = <T>(run: TestFunction<T>): TestFunction<T> => {
    return async (context) => {
      const { connectionString, destroy } = await createTestPostgres();
      try {
        return await postgres.newPool(connectionString, async () => {
          await run(context);
        });
      } finally {
        await destroy();
      }
    };
  };

  return wrap;
};

class RollbackError extends Error {}

export function withIsolatedTransaction(
  postgres: ReturnType<typeof createPostgres>,
) {
  const wrapTransaction = <T>(run: TestFunction<T>): TestFunction<T> => {
    return async (context) => {
      try {
        await postgres.newPool(inject('connectionString'), async () => {
          await postgres.transaction(async () => {
            await run(context);
            throw new RollbackError();
          });
        });
      } catch (error) {
        /* v8 ignore next -- @preserve */
        if (error instanceof RollbackError) {
          return;
        }
        /* v8 ignore next -- @preserve */
        throw error;
      }
    };
  };

  return wrapTransaction;
}

export const testIsolation = (postgres: ReturnType<typeof createPostgres>) => {
  return {
    db: withIsolatedDb(postgres),
    transaction: withIsolatedTransaction(postgres),
  };
};

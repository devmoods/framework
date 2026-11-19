import * as crypto from 'node:crypto';

import { inject, type TestFunction } from 'vitest';

import { createPostgres } from '../postgres.js';
import { sql, type SqlStatement } from '../sql.js';

/**
 * The same server and options as `baseUrl`, but another database.
 */
function withDatabase(baseUrl: string, dbName: string) {
  const url = new URL(baseUrl);
  url.pathname = `/${dbName}`;
  return url.toString();
}

/**
 * Run a statement that can not run inside the database it is about.
 * The connection is closed again, so a test never leaves one behind.
 */
async function runOnServer(statement: SqlStatement) {
  const setup = createPostgres({
    url: withDatabase(inject('connectionString'), 'postgres'),
  });
  try {
    await setup.query(statement);
  } finally {
    await setup.end();
  }
}

export async function createTestPostgres() {
  const baseUrl = inject('connectionString');

  const templateDbName = new URL(baseUrl).pathname.slice(1);
  const dbName = `test_${crypto.randomBytes(8).toString('hex')}`;

  await runOnServer(
    sql`CREATE DATABASE ${sql.identifier(dbName)} TEMPLATE ${sql.identifier(templateDbName)}`,
  );

  return {
    connectionString: withDatabase(baseUrl, dbName),
    destroy: async () => {
      await runOnServer(sql`DROP DATABASE IF EXISTS ${sql.identifier(dbName)}`);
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

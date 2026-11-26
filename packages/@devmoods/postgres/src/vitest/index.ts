import * as crypto from 'node:crypto';

import { inject, type TestFunction } from 'vitest';

import { copyDatabase, withDatabase } from './database.js';

import { createPostgres, type Postgres } from '../postgres.js';
import { sql } from '../sql.js';

/**
 * Run something that can not run inside the database it is about.
 * The connection is closed again, so a test never leaves one behind.
 */
async function runOnServer(run: (setup: Postgres) => Promise<unknown>) {
  const setup = createPostgres({
    url: withDatabase(inject('connectionString'), 'postgres'),
  });
  try {
    await run(setup);
  } finally {
    await setup.end();
  }
}

export async function createTestPostgres() {
  const templateUrl = inject('templateConnectionString');

  const templateDbName = decodeURIComponent(
    new URL(templateUrl).pathname.slice(1),
  );
  // The teardown of `setupTestTemplate()` uses the prefix to find databases
  // left behind by tests that did not finish. Postgres allows 63 characters.
  const prefix = templateDbName.replace(/_template$/, '').slice(0, 46);
  const dbName = `${prefix}_${crypto.randomBytes(8).toString('hex')}`;

  await runOnServer((setup) => copyDatabase(setup, templateDbName, dbName));

  return {
    connectionString: withDatabase(templateUrl, dbName),
    destroy: async () => {
      await runOnServer((setup) =>
        setup.query(
          sql`DROP DATABASE IF EXISTS ${sql.identifier(dbName)} WITH (FORCE)`,
        ),
      );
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

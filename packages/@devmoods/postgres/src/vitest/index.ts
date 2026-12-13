import * as crypto from 'node:crypto';

import { inject, onTestFinished, type TestContext } from 'vitest';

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

/**
 * A test function. `test()` gives it the test context, `test.each()` the
 * values of the case and `test.for()` both. The wrappers pass them all on.
 */
type TestFn<A extends unknown[]> = (...args: A) => unknown;

function isTestContext(value: unknown): value is TestContext {
  const context = value as Partial<TestContext> | null | undefined;
  return typeof context?.onTestFinished === 'function';
}

export const withIsolatedDb = (postgres: ReturnType<typeof createPostgres>) => {
  const wrap = <A extends unknown[]>(run: TestFn<A>) => {
    return async (...args: A): Promise<void> => {
      // Drop the database in an `onTestFinished` hook. They run in reverse
      // order, so this one runs after the hooks of the test, which can still
      // be connected (e.g. a LISTEN). Added before the first await, so it is
      // added to this test also when tests run at the same time.
      // `test.each()` gives no context, so then use the global hook.
      // The hook is added before the copy starts, so outside a test it throws
      // before there is a database to leave behind. It reads `database` only
      // when it runs, at the end of the test.
      const context = args.find(isTestContext);
      (context?.onTestFinished ?? onTestFinished)(async () => {
        // If the copy failed, the test already fails with that error.
        await database.then(
          ({ destroy }) => destroy(),
          () => {},
        );
      });

      const database = createTestPostgres();
      const { connectionString } = await database;
      await postgres.newPool(connectionString, async () => {
        await run(...args);
      });
    };
  };

  return wrap;
};

class RollbackError extends Error {}

export function withIsolatedTransaction(
  postgres: ReturnType<typeof createPostgres>,
) {
  const wrapTransaction = <A extends unknown[]>(run: TestFn<A>) => {
    return async (...args: A): Promise<void> => {
      try {
        await postgres.newPool(inject('connectionString'), async () => {
          await postgres.transaction(async () => {
            await run(...args);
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

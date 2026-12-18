/* c8 ignore start */
import * as crypto from 'node:crypto';

import { config } from '@devmoods/config';
import { type TestProject } from 'vitest/node';

import { closeTemplate, copyDatabase, withDatabase } from './database.js';

import { Migrator } from '../migrate.js';
import { createPostgres } from '../postgres.js';
import { sql } from '../sql.js';

declare module 'vitest' {
  export interface ProvidedContext {
    /** A migrated database shared by the tests. `isolate.transaction` uses it. */
    connectionString: string;
    /** The database `isolate.db` copies. Nobody can connect to it. */
    templateConnectionString: string;
  }
}

async function migrate(postgres: ReturnType<typeof createPostgres>) {
  const migrator = new Migrator({ postgres });
  await migrator.init();
  await migrator.runMigrations('up');
}

export async function setupTestTemplate(
  project: TestProject,
  migrateTestDb = true,
) {
  const dbName = `test_${crypto.randomBytes(8).toString('hex')}`;
  const templateDbName = `${dbName}_template`;

  const admin = createPostgres();

  async function teardown() {
    try {
      // Also drop the copies of tests that did not finish, for example because
      // of a timeout.
      const databases = await admin.all<{ datname: string }>(
        sql`SELECT datname FROM pg_database WHERE starts_with(datname, ${dbName})`,
      );
      const results = await Promise.allSettled(
        databases.map(({ datname }) =>
          admin.query(
            sql`DROP DATABASE IF EXISTS ${sql.identifier(datname)} WITH (FORCE)`,
          ),
        ),
      );
      const failed = results.find(({ status }) => status === 'rejected');
      if (failed?.status === 'rejected') {
        throw failed.reason;
      }
    } finally {
      await admin.end();
    }
  }

  try {
    await admin.query(sql`CREATE DATABASE ${sql.identifier(templateDbName)}`);
    if (migrateTestDb) {
      // Tests without isolation (e.g. SSR pages making parallel requests) use
      // the database in POSTGRES_URL, so it needs the migrations too.
      await migrate(admin);
    }

    // The databases live on the same server as the admin connection.
    const baseUrl = config.POSTGRES_URL || 'postgresql://localhost:5432';
    const templateUrl = withDatabase(baseUrl, templateDbName);

    if (migrateTestDb) {
      const template = createPostgres({ url: templateUrl });
      try {
        await migrate(template);
      } finally {
        await template.end();
      }
    }

    await closeTemplate(admin, templateDbName);
    // No test timeout here, so there is time to try again.
    await copyDatabase(admin, templateDbName, dbName, 15_000);

    project.provide('connectionString', withDatabase(baseUrl, dbName));
    project.provide('templateConnectionString', templateUrl);
  } catch (error) {
    // Keep the error that tells why the setup failed.
    await teardown().catch(() => {});
    throw error;
  }

  return teardown;
}

/**
 * The `setup` of a Vitest global setup file: it runs `setupTestTemplate(project)`, and drops
 * the databases at the end. Load the config first:
 *
 * ```ts
 * // src/setupTests.global.ts
 * import './config.js';
 * export { setup } from '@devmoods/postgres/vitest/global';
 * ```
 */
export async function setup(project: TestProject) {
  return setupTestTemplate(project);
}
/* c8 ignore stop */

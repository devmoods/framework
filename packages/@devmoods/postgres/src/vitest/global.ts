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
    // Also drop the copies of tests that did not finish, for example because
    // of a timeout.
    const databases = await admin.all<{ datname: string }>(
      sql`SELECT datname FROM pg_database WHERE starts_with(datname, ${dbName})`,
    );
    for (const { datname } of databases) {
      await admin.query(
        sql`DROP DATABASE IF EXISTS ${sql.identifier(datname)} WITH (FORCE)`,
      );
    }
    await admin.end();
  }

  try {
    await admin.query(sql`CREATE DATABASE ${sql.identifier(templateDbName)}`);
    await migrate(admin);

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
    await copyDatabase(admin, templateDbName, dbName);

    project.provide('connectionString', withDatabase(baseUrl, dbName));
    project.provide('templateConnectionString', templateUrl);
  } catch (error) {
    await teardown();
    throw error;
  }

  return teardown;
}
/* c8 ignore stop */

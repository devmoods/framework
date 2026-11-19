/* c8 ignore start */
import * as crypto from 'node:crypto';

import { config } from '@devmoods/config';
import { type TestProject } from 'vitest/node';

import { Migrator } from '../migrate.js';
import { createPostgres } from '../postgres.js';

declare module 'vitest' {
  export interface ProvidedContext {
    connectionString: string;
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
  const dbName = `test_${crypto.randomBytes(8).toString('hex')}_template`;

  const admin = createPostgres();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
  await admin.query(`CREATE DATABASE ${dbName}`);
  await migrate(admin);

  // The template lives on the same server as the admin connection.
  const url = new URL(config.POSTGRES_URL || 'postgresql://localhost:5432');
  url.pathname = `/${dbName}`;
  const connectionString = url.toString();

  const testPostgres = createPostgres({ url: connectionString });

  if (migrateTestDb) {
    await migrate(testPostgres);
  }
  await testPostgres.end();

  project.provide('connectionString', connectionString);

  return async function teardown() {
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  };
}
/* c8 ignore stop */

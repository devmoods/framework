/* c8 ignore start */
import * as crypto from 'node:crypto';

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

  const testPostgres = createPostgres({
    url: `postgresql://localhost:5432/${dbName}`,
  });

  if (migrateTestDb) {
    await migrate(testPostgres);
  }
  await testPostgres.end();

  project.provide('connectionString', `postgresql://localhost:5432/${dbName}`);

  return async function teardown() {
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  };
}
/* c8 ignore stop */

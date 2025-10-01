// eslint-disable-next-line import/order
import './config.js';

import * as crypto from 'node:crypto';

import { createPostgres, Migrator } from '@devmoods/express-extras';
import { type TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    connectionString: string;
  }
}

// eslint-disable-next-line import/no-default-export
export default async function setup(project: TestProject) {
  const dbName = `test_${crypto.randomBytes(8).toString('hex')}_template`;

  const admin = createPostgres();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
  await admin.query(`CREATE DATABASE ${dbName}`);
  await migrate(admin);

  const testPostgres = createPostgres({
    url: `postgresql://localhost:5432/${dbName}`,
  });

  await migrate(testPostgres);
  await testPostgres.end();

  project.provide('connectionString', `postgresql://localhost:5432/${dbName}`);

  return async function teardown() {
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  };
}

async function migrate(postgres: ReturnType<typeof createPostgres>) {
  const migrator = new Migrator({ postgres });
  await migrator.init();
  await migrator.runMigrations('up');
}

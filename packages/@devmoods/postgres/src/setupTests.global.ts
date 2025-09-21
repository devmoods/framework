/* c8 ignore start */

import * as crypto from 'node:crypto';

import { loadConfig } from '@devmoods/config';
import { type TestProject } from 'vitest/node';

import { postgresConfig } from './config.js';
import { createPostgres } from './postgres.js';

declare module 'vitest' {
  export interface ProvidedContext {
    connectionString: string;
  }
}

// eslint-disable-next-line import/no-default-export
export default async function setup(project: TestProject) {
  loadConfig(postgresConfig);

  const dbName = `test_${crypto.randomBytes(8).toString('hex')}_template`;

  const postgres = createPostgres();
  await postgres.query(`DROP DATABASE IF EXISTS ${dbName}`);
  await postgres.query(`CREATE DATABASE ${dbName}`);

  project.provide('connectionString', `postgresql://localhost:5432/${dbName}`);

  return async () => {
    await postgres.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await postgres.end();
  };
}

/* c8 ignore stop */

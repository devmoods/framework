/* c8 ignore start */

import { loadConfig } from '@devmoods/config';
import { type TestProject } from 'vitest/node';

import { postgresConfig } from './config.js';
import { createPostgres } from './postgres.js';

declare module 'vitest' {
  export interface ProvidedContext {
    connectionString: string;
  }
}

export async function setup(project: TestProject) {
  loadConfig(postgresConfig);

  const postgres = createPostgres();
  await postgres.query('DROP DATABASE IF EXISTS express_extras_test');
  await postgres.query('CREATE DATABASE express_extras_test');

  await postgres.query('DROP DATABASE IF EXISTS express_extras_migrations');
  await postgres.query('CREATE DATABASE express_extras_migrations');

  await postgres.query('DROP DATABASE IF EXISTS express_extras_generator');
  await postgres.query('CREATE DATABASE express_extras_generator');

  project.provide(
    'connectionString',
    `postgresql://localhost:5432/express_extras_test`,
  );

  await postgres.end();
}

export async function teardown() {}
/* c8 ignore stop */

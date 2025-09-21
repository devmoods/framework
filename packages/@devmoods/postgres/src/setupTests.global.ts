/* c8 ignore start */

import { loadConfig } from '@devmoods/config';

import { postgresConfig } from './config.js';
import { createPostgres } from './postgres.js';

export async function setup() {
  loadConfig(postgresConfig);

  const postgres = createPostgres();
  await postgres.query('DROP DATABASE IF EXISTS express_extras_test');
  await postgres.query('CREATE DATABASE express_extras_test');

  await postgres.query('DROP DATABASE IF EXISTS express_extras_migrations');
  await postgres.query('CREATE DATABASE express_extras_migrations');

  await postgres.query('DROP DATABASE IF EXISTS express_extras_generator');
  await postgres.query('CREATE DATABASE express_extras_generator');

  await postgres.end();
}

export async function teardown() {}
/* c8 ignore stop */

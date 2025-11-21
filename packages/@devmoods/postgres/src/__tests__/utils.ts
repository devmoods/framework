import * as crypto from 'node:crypto';

import { inject } from 'vitest';

import { createPostgres, type PostgresOptions } from '../postgres.js';
import { sql } from '../sql.js';

let setup: ReturnType<typeof createPostgres> | null = null;

export async function createTestPostgres(options: PostgresOptions = {}) {
  const url = inject('connectionString');

  if (!setup) {
    setup = createPostgres({
      url: new URL(`/postgres`, url).toString(),
    });
  }

  const templateDbName = new URL(url).pathname.slice(1);
  const dbName = `test_${crypto.randomBytes(8).toString('hex')}`;

  const result = await setup.get<{ exists: boolean }>(
    sql`SELECT EXISTS(SELECT 1 FROM pg_database WHERE datname = ${templateDbName}) as exists`,
  );

  /* v8 ignore next -- @preserve */
  if (!result.exists) {
    throw new Error(
      'Failed to create test database: template database does not exist',
    );
  }

  await setup.query(
    sql`CREATE DATABASE ${sql.identifier(dbName)} TEMPLATE ${sql.identifier(templateDbName)}`,
  );

  const postgres = createPostgres({
    url: new URL(`/${dbName}`, url).toString(),
    ...options,
  });

  return {
    postgres,
    async [Symbol.asyncDispose]() {
      await postgres.end();
      /* v8 ignore next -- @preserve */
      if (setup) {
        await setup.query(
          sql`DROP DATABASE IF EXISTS ${sql.identifier(dbName)}`,
        );
      }
    },
  };
}

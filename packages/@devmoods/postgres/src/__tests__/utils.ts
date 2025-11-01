import * as crypto from 'node:crypto';

import { inject } from 'vitest';

import { createPostgres, type PostgresOptions } from '../postgres.js';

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

  await setup.query(`CREATE DATABASE ${dbName} TEMPLATE ${templateDbName}`);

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
        await setup.query(`DROP DATABASE IF EXISTS ${dbName}`);
      }
    },
  };
}

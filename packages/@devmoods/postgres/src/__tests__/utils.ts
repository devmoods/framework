import { inject } from 'vitest';

import { createPostgres, type PostgresOptions } from '../postgres.js';

export function createTestPostgres(options: PostgresOptions = {}) {
  const url = inject('connectionString');
  const postgres = createPostgres({ url, ...options });

  return {
    postgres,
    async [Symbol.asyncDispose]() {
      await postgres.end();
    },
  };
}

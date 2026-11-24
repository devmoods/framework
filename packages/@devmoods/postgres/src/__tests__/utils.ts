import { createPostgres, type PostgresOptions } from '../postgres.js';
import { createTestPostgres as createTestDatabase } from '../vitest/index.js';

export async function createTestPostgres(options: PostgresOptions = {}) {
  const { connectionString, destroy } = await createTestDatabase();

  const postgres = createPostgres({ url: connectionString, ...options });

  return {
    postgres,
    async [Symbol.asyncDispose]() {
      await postgres.end();
      await destroy();
    },
  };
}

import { createPostgres, sql } from '@devmoods/express-extras';
import { expect, test } from 'vitest';

import { getTable, readTables } from '../structure.js';

test('readTables', async () => {
  const tables = await readTables();
  expect(tables).toBeDefined();
});

test('readTables refreshes cached table metadata', async () => {
  const postgres = createPostgres();
  const tableName = `metadata_refresh_${crypto.randomUUID().replaceAll('-', '')}`;

  try {
    await readTables(postgres.connectionString);
    await postgres.query(
      sql`CREATE TABLE ${sql.identifier(tableName)} (id serial PRIMARY KEY)`,
    );
    await readTables(postgres.connectionString);
    await expect(
      getTable(`public.${tableName}`, postgres.connectionString),
    ).resolves.toMatchObject({ tableName });
  } finally {
    await postgres.end();
  }
});

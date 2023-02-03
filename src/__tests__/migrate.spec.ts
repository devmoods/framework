import * as path from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';

import { Migrator } from '../migrate.js';
import { createPostgres } from '../postgres.js';

let postgres: ReturnType<typeof createPostgres>;
let migrator: Migrator;
beforeAll(async () => {
  postgres = createPostgres();

  migrator = new Migrator({
    postgres,
    pathToMigrations: path.resolve(
      process.cwd(),
      'src',
      '__tests__',
      '__migrations__'
    ),
  });
});

afterAll(async () => {
  await postgres.end();
});

test('migrate.init', async () => {
  await postgres.query('DROP TABLE IF EXISTS migrations');
  await migrator.init();

  // Make sure the migrations table exists
  await postgres.query('SELECT * FROM migrations');
});

test('migrate.getMigrations', async () => {
  await postgres.query('DROP TABLE IF EXISTS migrations');
  await migrator.init();

  const migrations = await migrator.getMigrations();
  expect(migrations.length).toEqual(1);
  expect(migrations[0].name).toEqual('test');
  expect(migrations[0].version).toEqual(1);
});

test('migrate.run', async () => {
  await postgres.query('DROP TABLE IF EXISTS migrations');
  await migrator.init();

  let version = await migrator.runMigrations('up');
  expect(version).toEqual(1);

  version = await migrator.runMigrations('down');
  expect(version).toEqual(0);
});

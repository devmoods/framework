import * as path from 'node:path';

import { afterAll, beforeAll, expect, test } from 'vitest';

import { Migrator } from '../migrate.js';
import { createPostgres } from '../postgres.js';

let postgres: ReturnType<typeof createPostgres>;
let migrator: Migrator;
beforeAll(async () => {
  postgres = createPostgres({
    url: 'postgresql://localhost:5432/express_extras_migrations',
  });

  migrator = new Migrator({
    postgres,
    pathToMigrations: path.resolve(
      process.cwd(),
      'src',
      '__tests__',
      '__migrations__',
    ),
  });
});

afterAll(async () => {
  await postgres.end();
});

test('migrate.init', async () => {
  await postgres.clear(true);
  await migrator.init();

  // Make sure the migrations table exists
  await postgres.query('SELECT * FROM migrations');
});

test('migrate.getMigrations', async () => {
  await postgres.clear(true);
  await migrator.init();

  const migrations = await migrator.getMigrations();
  expect(migrations.length).toEqual(2);
  expect(migrations[0].name).toEqual('a');
  expect(migrations[0].version).toEqual(1);

  expect(migrations[1].name).toEqual('b');
  expect(migrations[1].version).toEqual(2);
});

test('migrate.run', async () => {
  await postgres.clear(true);
  await migrator.init();

  let version = await migrator.runMigrations('up');
  expect(version).toEqual(2);

  version = await migrator.runMigrations('down');
  expect(version).toEqual(1);

  version = await migrator.runMigrations('down');
  expect(version).toEqual(0);
});

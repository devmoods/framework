import { promises as fs } from 'node:fs';
import * as path from 'node:path';

import { Command } from 'commander';

import { asCli, Migrator } from '../migrate.js';
import { createTestPostgres } from './utils.js';

const defaultPathToMigrations = path.resolve(
  process.cwd(),
  'src',
  '__tests__',
  '__migrations__',
);

test('migrate.init', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  const migrator = new Migrator({
    postgres,
    pathToMigrations: defaultPathToMigrations,
  });

  expect(await migrator.init()).toEqual(true);

  // Make sure the migrations table exists
  await postgres.query('SELECT * FROM migrations');

  // Should be fine to run twice
  expect(await migrator.init()).toEqual(false);
});

test('migrate.getMigrations', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  const migrator = new Migrator({
    postgres,
    pathToMigrations: defaultPathToMigrations,
  });

  await migrator.init();

  const migrations = await migrator.getMigrations();

  expect(migrations.length).toEqual(5);
  expect(migrations[0].name).toEqual('a');
  expect(migrations[0].version).toEqual(1);

  expect(migrations[1].name).toEqual('b');
  expect(migrations[1].version).toEqual(2);

  expect(migrations[2].name).toEqual('c');
  expect(migrations[2].version).toEqual(3);

  expect(migrations[3].name).toEqual('d');
  expect(migrations[3].version).toEqual(4);

  expect(migrations[4].name).toEqual('e');
  expect(migrations[4].version).toEqual(5);
});

test('migrate.run', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  const migrator = new Migrator({
    postgres,
    pathToMigrations: defaultPathToMigrations,
  });

  // @ts-expect-error test invalid value
  await expect(migrator.runMigrations('invalid')).rejects.toThrow();

  let version = await migrator.runMigrations('up');
  expect(version).toEqual(5);

  // No-op when running two many ups
  version = await migrator.runMigrations('up');
  expect(version).toEqual(5);

  version = await migrator.runMigrations('down');
  expect(version).toEqual(4);

  version = await migrator.runMigrations('down');
  expect(version).toEqual(3);

  version = await migrator.runMigrations('down');
  expect(version).toEqual(2);

  version = await migrator.runMigrations('down');
  expect(version).toEqual(1);

  version = await migrator.runMigrations('down');
  expect(version).toEqual(0);

  // No-op when running two many downs
  version = await migrator.runMigrations('down');
  expect(version).toEqual(0);
});

test('migrate.create', async () => {
  expect.assertions(3);

  await using handle = await createTestPostgres();
  const { postgres } = handle;

  const migrator = new Migrator({
    postgres,
    pathToMigrations: defaultPathToMigrations,
  });

  const oldFn = fs.writeFile;
  fs.writeFile = vi.fn();

  await migrator.create('foo', 'ts');
  expect(fs.writeFile).toHaveBeenCalledTimes(1);

  await migrator.create('bar', 'sql');
  expect(fs.writeFile).toHaveBeenCalledTimes(2);

  await expect(migrator.create(null)).rejects.toThrow(
    'Missing positional argument <name>',
  );

  fs.writeFile = oldFn;
});

test('migrate empty', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await using pathToMigrations = await fs.mkdtempDisposable('migrations');

  const migrator = new Migrator({
    postgres,
    pathToMigrations: pathToMigrations.path,
  });

  await migrator.init();
  await migrator.create('foo', 'sql');

  const migrations = await migrator.getMigrations();
  expect(migrations.length).toEqual(1);
});

test('asCli', async () => {
  const oldFn = fs.writeFile;
  fs.writeFile = vi.fn();

  const program = new Command();
  asCli(program, {
    wrap: (action) => {
      return async (...args) => {
        await action(...args);
      };
    },
  });

  program.exitOverride();
  expect(program.commands.length).toEqual(4);

  await program.parseAsync(['node', 'migrate', 'init']);
  await program.parseAsync(['node', 'migrate', 'init']);
  await program.parseAsync(['node', 'migrate', 'up']);
  await program.parseAsync(['node', 'migrate', 'down']);
  await program.parseAsync(['node', 'migrate', 'create', 'foo']);
  await program.parseAsync([
    'node',
    'migrate',
    'create',
    'bar',
    '--typescript',
  ]);
  await fs.rmdir('db/migrations');

  fs.writeFile = oldFn;
});

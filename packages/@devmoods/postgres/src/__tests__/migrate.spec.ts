import { promises as fs } from 'node:fs';
import * as path from 'node:path';

import { Command } from 'commander';

import { createTestPostgres } from './utils.js';

import { asCli, Migrator } from '../migrate.js';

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
  expect(migrations).toEqual([
    expect.objectContaining({
      filename: expect.stringContaining('1_a.ts'),
      version: 1,
      name: 'a',
    }),
    expect.objectContaining({
      filename: expect.stringContaining('2_b.ts'),
      version: 2,
      name: 'b',
    }),
    expect.objectContaining({
      filename: expect.stringContaining('3_c.ts'),
      version: 3,
      name: 'c',
    }),
    expect.objectContaining({
      filename: expect.stringContaining('4_d.sql'),
      version: 4,
      name: 'd',
    }),
    expect.objectContaining({
      filename: expect.stringContaining('5_e.sql'),
      version: 5,
      name: 'e',
    }),
  ]);
});

test('migrate only recognizes complete migration filenames', () => {
  const migrator = new Migrator();

  expect('1_valid.sql'.match(migrator.filenameRegExp)).not.toBeNull();
  expect('prefix_1_invalid.sql'.match(migrator.filenameRegExp)).toBeNull();
  expect('1_invalid.sql.bak'.match(migrator.filenameRegExp)).toBeNull();
  expect('1_.sql'.match(migrator.filenameRegExp)).toBeNull();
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

  // The lock should be acquired by one of the promises
  let version = await Promise.any([
    migrator.runMigrations('up'),
    migrator.runMigrations('up'),
    migrator.runMigrations('up'),
  ]);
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
  expect.assertions(5);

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

  expect(fs.writeFile).toHaveBeenCalledWith(
    expect.stringContaining('0006_foo.ts'),
    expect.any(String),
  );

  vi.clearAllMocks();

  await migrator.create('bar', 'sql');
  expect(fs.writeFile).toHaveBeenCalledTimes(1);
  expect(fs.writeFile).toHaveBeenCalledWith(
    expect.stringContaining('0006_bar.sql'),
    expect.any(String),
  );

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

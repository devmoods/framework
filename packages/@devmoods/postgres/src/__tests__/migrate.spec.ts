import { promises as fs } from 'node:fs';
import * as path from 'node:path';

import { overrideConfig } from '@devmoods/config';
import { Command } from 'commander';

import { createTestPostgres } from './utils.js';

import { asCli, Migrator } from '../migrate.js';
import { PostgresError } from '../postgres.js';
import { sql } from '../sql.js';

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

test('migrate reads the current version from the newest row', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  const migrator = new Migrator({
    postgres,
    pathToMigrations: defaultPathToMigrations,
  });
  await migrator.init();

  // Fast migrations finish within the same millisecond, and the clocks of
  // two machines are never the same, so `run_at` says nothing about the order.
  const runAt = new Date();
  const earlier = new Date(runAt.getTime() - 60_000);
  await postgres.query(
    sql`INSERT INTO migrations (version, run_at) VALUES (1, ${runAt}), (2, ${runAt}), (3, ${runAt}), (4, ${earlier})`,
  );

  expect(await migrator.getCurrentVersion()).toEqual(4);
});

test('migrate only reads markers that are on a line of their own', async () => {
  await using directory = await fs.mkdtempDisposable('migrations');
  const migrator = new Migrator({ pathToMigrations: directory.path });

  const read = async (content: string) => {
    const filename = path.join(directory.path, '1_test.sql');
    await fs.writeFile(filename, content);
    const migration = await migrator.readMigrationFile(filename);
    return {
      useTransaction: migration.useTransaction,
      up: migration.up(vi.fn()),
      down: migration.down(vi.fn()),
    };
  };

  // The words are also used in comments and in SQL
  const up = [
    'CREATE TABLE a (id int);',
    '-- We can rollback this later, and need no transaction tricks for it',
    'SAVEPOINT before_b;',
    'CREATE TABLE b (id int);',
    'ROLLBACK TO SAVEPOINT before_b;',
    "INSERT INTO a_log (message) VALUES ('no transaction -- rollback -- here');",
  ].join('\n');

  expect(await read(`${up}\n\n-- ROLLBACK --\n\nDROP TABLE a;\n`)).toEqual({
    useTransaction: true,
    up,
    down: 'DROP TABLE a;',
  });

  expect(await read(`${up}\n`)).toEqual({
    useTransaction: true,
    up,
    down: '',
  });

  for (const [noTransaction, rollback] of [
    ['-- NO TRANSACTION --', '-- ROLLBACK --'],
    ['--no transaction', '--rollback'],
    ['  -- NOTRANSACTION --  ', '---- Rollback ----'],
    ['NO TRANSACTION', 'ROLLBACK'],
  ]) {
    // Windows line endings
    for (const newline of ['\n', '\r\n']) {
      expect(
        await read(
          [noTransaction, 'SELECT 1;', rollback, 'SELECT 2;', ''].join(newline),
        ),
      ).toEqual({
        useTransaction: false,
        up: `${noTransaction.trimStart()}${newline}SELECT 1;`,
        down: 'SELECT 2;',
      });
    }
  }
});

test('migrate passes values to the query, and keeps the error of a failed migration', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  const migrator = new Migrator({
    postgres,
    pathToMigrations: defaultPathToMigrations,
    verbose: false,
  });

  const results: unknown[] = [];
  await migrator.migrate(
    {
      async up(query) {
        results.push(await query('SELECT $1::int AS n', [1]));
        results.push(await query(sql`SELECT ${2}::int AS n`));
      },
      down() {},
    },
    'up',
  );
  expect(results).toEqual([
    expect.objectContaining({ rows: [{ n: 1 }] }),
    expect.objectContaining({ rows: [{ n: 2 }] }),
  ]);

  await expect(
    migrator.migrate({ up() {}, down: () => 'DROP TABLE missing' }, 'down'),
  ).rejects.toSatisfy((error) => {
    expect(error).toMatchObject({
      message: 'Migration failed: table "missing" does not exist',
      cause: expect.any(PostgresError),
    });
    return true;
  });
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
  await using handle = await createTestPostgres();
  const restoreConfig = overrideConfig({
    POSTGRES_URL: handle.postgres.connectionString,
  });
  const writeFileSpy = vi.spyOn(fs, 'writeFile').mockResolvedValue(undefined);

  try {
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
  } finally {
    restoreConfig();
    writeFileSpy.mockRestore();
    await fs.rm('db/migrations', { recursive: true, force: true });
  }
});

test('migrate.isInstalled works inside a transaction and surfaces non-ENOENT errors', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;
  await using directory = await fs.mkdtempDisposable('migrations');

  const migrator = new Migrator({
    postgres,
    pathToMigrations: directory.path,
    verbose: false,
  });

  // Checking before init inside a transaction must not abort the transaction.
  await postgres.transaction(async () => {
    expect(await migrator.isInstalled()).toEqual(false);
    expect(await postgres.get('SELECT 1 AS n')).toEqual({ n: 1 });
  });

  await migrator.init();
  expect(await migrator.isInstalled()).toEqual(true);

  const missingDirMigrator = new Migrator({
    postgres,
    pathToMigrations: path.join(directory.path, 'does-not-exist'),
    verbose: false,
  });
  expect(await missingDirMigrator.isInstalled()).toEqual(false);

  const permissionError = Object.assign(new Error('permission denied'), {
    code: 'EACCES',
  });
  const statSpy = vi.spyOn(fs, 'stat').mockRejectedValueOnce(permissionError);
  try {
    await expect(migrator.isInstalled()).rejects.toBe(permissionError);
  } finally {
    statSpy.mockRestore();
  }
});

test('migrate executes returned SqlStatement and rejects missing direction handlers', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  const migrator = new Migrator({
    postgres,
    pathToMigrations: defaultPathToMigrations,
    verbose: false,
  });

  await migrator.migrate(
    {
      up: () => sql`CREATE TABLE sql_stmt_test (id int primary key)`,
      down: () => sql`   `,
    },
    'up',
  );
  await migrator.migrate(
    {
      up: () => sql`INSERT INTO sql_stmt_test (id) VALUES (${42})`,
      down: () => sql`   `,
    },
    'up',
  );
  await migrator.migrate(
    {
      up: () => sql``,
      down: () => sql`   `,
    },
    'down',
  );

  expect(await postgres.all('SELECT id FROM sql_stmt_test')).toEqual([
    { id: 42 },
  ]);

  await expect(
    migrator.migrate({ up: () => {} } as any, 'down'),
  ).rejects.toThrow(
    'Migration failed: Migration does not export a "down" function',
  );
});

test('migrate rejects duplicate, zero, and out-of-range migration versions', async () => {
  await using directory = await fs.mkdtempDisposable('migrations');
  const migrator = new Migrator({
    pathToMigrations: directory.path,
    verbose: false,
  });

  await fs.writeFile(path.join(directory.path, '0_zero.sql'), 'SELECT 1;');
  await expect(migrator.getMigrations()).rejects.toThrow(
    /Invalid migration version 0/,
  );
  await fs.unlink(path.join(directory.path, '0_zero.sql'));

  await fs.writeFile(
    path.join(directory.path, '2147483648_too_big.sql'),
    'SELECT 1;',
  );
  await expect(migrator.getMigrations()).rejects.toThrow(
    /Invalid migration version 2147483648/,
  );
  await fs.unlink(path.join(directory.path, '2147483648_too_big.sql'));

  await fs.writeFile(path.join(directory.path, '0002_a.sql'), 'SELECT 1;');
  await fs.writeFile(path.join(directory.path, '2_b.sql'), 'SELECT 1;');
  await expect(migrator.getMigrations()).rejects.toThrow(
    'Duplicate migration version 2: "0002_a.sql" and "2_b.sql"',
  );
});

test('migrate rejects multiple ROLLBACK markers and missing down migration file', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;
  await using directory = await fs.mkdtempDisposable('migrations');

  const migrator = new Migrator({
    postgres,
    pathToMigrations: directory.path,
    verbose: false,
  });

  const multiRollback = path.join(directory.path, '1_multi.sql');
  await fs.writeFile(
    multiRollback,
    'SELECT 1;\n-- ROLLBACK --\nSELECT 2;\n-- ROLLBACK --\nSELECT 3;\n',
  );
  await expect(migrator.readMigrationFile(multiRollback)).rejects.toThrow(
    /contains multiple ROLLBACK markers/,
  );

  await migrator.init();
  await expect(migrator.executeMigration([], 5, 'down')).rejects.toThrow(
    'Migration file for current version 5 was not found',
  );
});

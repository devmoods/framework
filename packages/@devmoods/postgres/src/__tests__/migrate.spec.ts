import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify, styleText } from 'node:util';

import { overrideConfig } from '@devmoods/config';
import { Command } from 'commander';

import { createTestPostgres } from './utils.js';

import { asCli, Migrator } from '../migrate.js';
import { PostgresError } from '../postgres.js';
import { formatSql, sql } from '../sql.js';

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

  // One runs the migrations. The others wait for it, and find nothing to run.
  const versions = await Promise.all([
    migrator.runMigrations('up'),
    migrator.runMigrations('up'),
    new Migrator({
      postgres,
      pathToMigrations: defaultPathToMigrations,
    }).runMigrations('up'),
  ]);

  expect(versions).toEqual([5, 5, 5]);
  expect(
    await postgres.all(sql`SELECT version FROM migrations ORDER BY id`),
  ).toEqual([1, 2, 3, 4, 5].map((version) => ({ version })));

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

test('migrate sends formatted SQL to the default and custom loggers', async () => {
  await using handle = await createTestPostgres({ printSql: false });
  const migrator = new Migrator({ postgres: handle.postgres });
  const migration = { up: () => 'select 1', down() {} };
  const formatted = styleText('yellow', formatSql('select 1'));
  using output = vi.spyOn(console, 'log').mockImplementation(() => {});

  await migrator.migrate(migration, 'up');

  expect(output).toHaveBeenCalledExactlyOnceWith(formatted);

  migrator.verbose = false;
  const log = vi.fn();
  migrator.log = log;
  await migrator.migrate(migration, 'up');

  expect(log).toHaveBeenCalledExactlyOnceWith(formatted);
});

test('migrate passes values to the query, and keeps the error of a failed migration', async () => {
  await using handle = await createTestPostgres({ printSql: false });
  const { postgres } = handle;
  using format = vi.spyOn(await import('../sql.js'), 'formatSql');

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

  expect(format).not.toHaveBeenCalled();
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

test('a new TypeScript migration runs, and passes tsc and the shared lint and format configs', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;
  // In the package, so `@devmoods/postgres` and the tools are found
  await using directory = await fs.mkdtempDisposable('migrations');

  const migrator = new Migrator({
    postgres,
    pathToMigrations: path.resolve(directory.path),
    verbose: false,
  });

  const filename = await migrator.create('foo', 'ts');

  expect(await migrator.runMigrations('up')).toEqual(1);
  expect(await migrator.runMigrations('down')).toEqual(0);

  const writeConfig = (tool: 'oxlint' | 'oxfmt') =>
    fs.writeFile(
      path.join(directory.path, `${tool}.config.ts`),
      `export { ${tool}Config as default } from '@devmoods/oxc';\n`,
    );
  await writeConfig('oxlint');
  await writeConfig('oxfmt');
  await fs.writeFile(
    path.join(directory.path, 'tsconfig.json'),
    JSON.stringify({
      extends: path.resolve('../../../tsconfig.json'),
      compilerOptions: { types: ['node'] },
      include: ['*_*.ts'],
    }),
  );

  // Rejects with the output of the tool when it finds a problem
  const run = (command: string, ...args: string[]) =>
    promisify(execFile)(command, args, { cwd: directory.path });

  const bin = (name: string) =>
    path.resolve('../../../node_modules/.bin', name);

  const file = path.basename(filename);

  await run(bin('oxlint'), '-c', 'oxlint.config.ts', file);
  await run(bin('oxfmt'), '-c', 'oxfmt.config.ts', '--check', file);
  await run(bin('tsc'), '-p', 'tsconfig.json');

  // Vitest compiles the file. An app runs it with Node, which strips the types.
  const { stdout } = await run(
    process.execPath,
    '--input-type=module',
    '--eval',
    `console.log(Object.keys(await import(${JSON.stringify(pathToFileURL(filename).href)})).join())`,
  );

  expect(stdout.trim()).toEqual('down,up');
}, 60_000);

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
    for (const command of program.commands) {
      command.exitOverride().configureOutput({ writeErr: () => {} });
    }

    expect(program.commands.length).toEqual(4);

    await program.parseAsync(['node', 'migrate', 'init']);
    await program.parseAsync(['node', 'migrate', 'init']);
    await program.parseAsync(['node', 'migrate', 'up']);
    await program.parseAsync(['node', 'migrate', 'down']);
    await program.parseAsync(['node', 'migrate', 'up', '--lock-timeout', '0']);
    await program.parseAsync([
      'node',
      'migrate',
      'down',
      '--lock-timeout',
      '1000',
    ]);
    for (const value of ['-1', 'abc', '', 'Infinity']) {
      await expect(
        program.parseAsync(['node', 'migrate', 'up', '--lock-timeout', value]),
      ).rejects.toMatchObject({
        code: 'commander.invalidArgument',
        message: expect.stringContaining(
          'Give a number of milliseconds, 0 or more.',
        ),
      });
    }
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

test('migrate waits for the lock until lockTimeout, and says what to do', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;
  await using directory = await fs.mkdtempDisposable('migrations');

  for (const lockTimeout of [-1, Number.NaN, Infinity, '5' as any]) {
    expect(
      () =>
        new Migrator({
          postgres,
          pathToMigrations: directory.path,
          lockTimeout,
        }),
    ).toThrow(RangeError);
  }

  expect(new Migrator({ postgres }).lockTimeout).toEqual(10 * 60 * 1000);

  const migrator = (lockTimeout: number) =>
    new Migrator({
      postgres,
      pathToMigrations: directory.path,
      verbose: false,
      lockTimeout,
    });

  await postgres.advisoryLock('migration-lock', async () => {
    for (const lockTimeout of [0, 50]) {
      await expect(migrator(lockTimeout).runMigrations('up')).rejects.toSatisfy(
        (error) => {
          expect(error).toMatchObject({
            message: `Another process has run migrations for more than ${lockTimeout}ms. Wait for it to finish and try again, or give a higher lockTimeout.`,
            cause: expect.objectContaining({
              message: expect.stringMatching(/^Advisory lock timeout/),
            }),
          });

          return true;
        },
      );
    }
  });

  // The waiting one runs when the other one is done
  let release!: () => void;
  const holding = postgres.advisoryLock(
    'migration-lock',
    () => new Promise<void>((resolve) => (release = resolve)),
  );
  await vi.waitFor(() => expect(release).toBeDefined());
  const waiting = migrator(10_000).runMigrations('up');
  setTimeout(() => release(), 100);
  await holding;

  expect(await waiting).toEqual(0);

  // A bad lockTimeout set after the constructor is not read as a timeout
  const badTimeout = migrator(0);
  badTimeout.lockTimeout = Number.NaN;

  await expect(badTimeout.runMigrations('up')).rejects.toThrow(
    new RangeError(
      'Advisory lock timeout must be a non-negative finite number',
    ),
  );

  // Errors from the migrations are not changed
  await fs.writeFile(
    path.join(directory.path, '1_fails.sql'),
    'SELECT * FROM missing;',
  );

  await expect(migrator(0).runMigrations('up')).rejects.toThrow(
    'Migration failed: relation "missing" does not exist',
  );
});

test('migrate throws instead of skipping a migration below the current version', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;
  await using directory = await fs.mkdtempDisposable('migrations');

  const migrator = new Migrator({
    postgres,
    pathToMigrations: directory.path,
    verbose: false,
  });
  const write = (filename: string, table: string) =>
    fs.writeFile(
      path.join(directory.path, filename),
      `CREATE TABLE ${table} (id int);\n-- ROLLBACK --\nDROP TABLE ${table};\n`,
    );

  const tables = async () =>
    (
      await postgres.all<{ name: string }>(
        sql`SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'migrations' ORDER BY tablename`,
      )
    ).map(({ name }) => name);

  await write('0001_a.sql', 'a');
  await write('0003_c.sql', 'c');

  expect(await migrator.runMigrations('up')).toEqual(3);

  // A rollback and a new run store versions out of order, and that is fine
  expect(await migrator.runMigrations('down')).toEqual(1);
  expect(await migrator.runMigrations('up')).toEqual(3);

  // Two branches: the one with 0003 was deployed before the one with 0002
  await write('0002_b.sql', 'b');
  const error =
    'Migration "0002_b.sql" never ran, but the database is already at version 3. Give it a version above 3, in the filename, and run the migrations again.';

  await expect(migrator.runMigrations('up')).rejects.toThrow(error);
  // A rollback would store version 2, as if it ran
  await expect(migrator.runMigrations('down')).rejects.toThrow(error);
  expect(await migrator.getCurrentVersion()).toEqual(3);
  expect(await tables()).toEqual(['a', 'c']);

  await fs.rename(
    path.join(directory.path, '0002_b.sql'),
    path.join(directory.path, '0004_b.sql'),
  );

  expect(await migrator.runMigrations('up')).toEqual(4);
  expect(await tables()).toEqual(['a', 'b', 'c']);

  // Several are named
  await write('0006_d.sql', 'd');

  expect(await migrator.runMigrations('up')).toEqual(6);

  await write('0002_x.sql', 'x');
  await write('0005_y.sql', 'y');

  await expect(migrator.runMigrations('up')).rejects.toThrow(
    'Migrations "0002_x.sql", "0005_y.sql" never ran, but the database is already at version 6. Give them versions above 6, in the filename, and run the migrations again.',
  );

  // The file of the current version is gone
  await fs.unlink(path.join(directory.path, '0006_d.sql'));

  await expect(migrator.runMigrations('up')).rejects.toThrow(
    'Give them versions above 6,',
  );
});

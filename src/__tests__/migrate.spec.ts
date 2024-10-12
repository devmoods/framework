import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach } from 'node:test';

import { Migrator, cli, runCli } from '../migrate.js';
import { createPostgres } from '../postgres.js';

let postgres: ReturnType<typeof createPostgres>;
let migrator: Migrator;

const TMP_PATH = '/tmp/devmoods-express-extras-migrations';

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

beforeEach(async () => {
  await postgres.clear(false);
  await postgres.clear(true);
});

afterEach(() => {
  /* v8 ignore next 3 */
  vi.resetAllMocks();
  vi.clearAllMocks();
});

afterAll(async () => {
  await postgres.end();
});

test('migrate.init', async () => {
  expect(await migrator.init()).toEqual(true);

  // Make sure the migrations table exists
  await postgres.query('SELECT * FROM migrations');

  // Should be fine to run twice
  expect(await migrator.init()).toEqual(false);
});

test('migrate.getMigrations', async () => {
  await migrator.init();

  const migrations = await migrator.getMigrations();

  expect(migrations.length).toEqual(3);
  expect(migrations[0].name).toEqual('a');
  expect(migrations[0].version).toEqual(1);

  expect(migrations[1].name).toEqual('b');
  expect(migrations[1].version).toEqual(2);

  expect(migrations[2].name).toEqual('c');
  expect(migrations[2].version).toEqual(3);
});

test('migrate.runCli', async () => {
  await postgres.clear(true);
  vi.spyOn(console, 'error').mockImplementation(() => {});

  const oldFn = fs.promises.writeFile;
  fs.promises.writeFile = vi.fn();

  const showHelp = vi.fn();
  expect(runCli([], {}, showHelp)).rejects.toThrow();
  expect(showHelp).toHaveBeenCalled();

  expect(runCli(['invalid'], {})).rejects.toThrow('Invalid action invalid');

  await runCli(['init'], {});
  await runCli(['init'], {});
  await runCli(['up'], {});
  await runCli(['down'], {});

  expect(runCli(['create'], { typescript: true })).rejects.toThrow(
    'Missing positional argument <name>',
  );

  await runCli(['create', 'test'], { typescript: false });

  fs.promises.writeFile = oldFn;
});

test('migrate.run', async () => {
  await postgres.clear(true);

  // @ts-expect-error test invalid value
  expect(migrator.runMigrations('invalid')).rejects.toThrow();

  let version = await migrator.runMigrations('up');
  expect(version).toEqual(3);

  // No-op when running two many ups
  version = await migrator.runMigrations('up');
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

  const oldFn = fs.promises.writeFile;
  fs.promises.writeFile = vi.fn();

  await migrator.create('foo', 'ts');
  expect(fs.promises.writeFile).toHaveBeenCalledTimes(1);

  await migrator.create('bar', 'sql');
  expect(fs.promises.writeFile).toHaveBeenCalledTimes(2);

  expect(migrator.create(null)).rejects.toThrow(
    'Missing positional argument <name>',
  );

  fs.promises.writeFile = oldFn;
});

test('migrate cli', async () => {
  expect.assertions(1);

  vi.spyOn(console, 'error').mockImplementation(() => {});

  // @ts-expect-error issues with mock
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => {});

  await cli();
  expect(exit).toHaveBeenCalledWith(2);

  vi.restoreAllMocks();
});

test('migrate empty', async () => {
  fs.rmSync(TMP_PATH, { recursive: true, force: true });
  // eslint-disable-next-line @typescript-eslint/no-shadow
  const migrator = new Migrator({ pathToMigrations: TMP_PATH });
  await migrator.init();
  await migrator.create('foo', 'sql');
  const migrations = await migrator.getMigrations();
  expect(migrations.length).toEqual(1);
});

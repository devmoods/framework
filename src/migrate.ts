import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import chalk from 'chalk';
import meow from 'meow';
import { createPostgres } from './postgres';

const postgres = createPostgres({
  onError() {},
});

const readdir = promisify(fs.readdir);
const writeFile = promisify(fs.writeFile);

type Migration = {
  name: string;
  filename: string;
  version: number;
};

type MigrationAction = 'up' | 'down' | 'init' | 'create';

const pathToMigrations = path.resolve(process.cwd(), 'db', 'migrations');
const migrationTableName = 'migrations';
const filenameRegExp = /(\d+)_(.*)\.(js)/;

const cli = meow(
  `
  Usage
    $ migrate init
    $ migrate up
    $ migrate down
    $ migrate create <name>
`,
  {
    description: 'PostgreSQL migration tool',
  }
);

let verbose = !cli.flags.silent;

const args = cli.input.slice();
const action = args.shift();

function isValidAction(
  action: string | null | undefined
): action is MigrationAction {
  return action != null && ['init', 'up', 'down', 'create'].includes(action);
}

run(action, ...args);

async function run(action: string | undefined, ...args: Array<string>) {
  try {
    if (!isValidAction(action)) {
      cli.showHelp();
      return;
    }

    switch (action) {
      case 'up':
      case 'down':
        await runMigrations(action);
        break;

      case 'init':
        await init();
        log(chalk.green('Migrations table was successfully setup.'));
        break;

      case 'create':
        const createdMigration = await create(args[0]);
        log(chalk.green('Created migration', createdMigration));
        break;
    }
  } catch (error) {
    console.error(chalk.red(error.message));
  } finally {
    process.exit(0);
  }
}

async function init() {
  return postgres.query(`
    CREATE TABLE ${migrationTableName} (
      id serial PRIMARY KEY,
      version int NOT NULL,
      run_at timestamp NOT NULL
    );
  `);
}

async function create(name: string | null | undefined) {
  if (!name) {
    throw new Error('Missing positional argument <name>');
  }

  const existingMigrations = await getMigrations();
  const lastVersion = existingMigrations.length
    ? existingMigrations[existingMigrations.length - 1].version
    : 0;

  const filename = path.join(pathToMigrations, `${lastVersion + 1}_${name}.js`);
  const template =
    '\nmodule.exports = {\n  up() {\n\n  },\n  down() {\n\n  }\n}';

  await writeFile(filename, template);
  return filename;
}

async function runMigrations(direction: 'up' | 'down') {
  if (direction !== 'up' && direction !== 'down') {
    throw new Error('Only up and down are supported.');
  }

  const migrations = await getMigrations();
  const currentVersion = await getCurrentVersion();
  return executeMigration(migrations, currentVersion, direction);
}

function log(...args: Array<any>) {
  if (verbose) {
    console.log(...args);
  }
}

async function executeMigration(
  migrations: Array<Migration>,
  currentVersion: number,
  direction: 'up' | 'down'
) {
  if (direction === 'up') {
    const pendingMigrations = getPendingMigrations(migrations, currentVersion);

    if (!pendingMigrations.length) {
      log(chalk.green('No pending migrations'));
      return Promise.resolve();
    }

    for (const migration of pendingMigrations) {
      log('Running migration', migration.filename);
      await migrate(migration, direction);
      await updateCurrentVersion(migration.version);
    }

    log(chalk.green('Done!'));
  } else {
    const previousMigrations = getPreviousMigrations(
      migrations,
      currentVersion
    );
    const previousMigration = previousMigrations[0];
    const updatedVersion = previousMigration ? previousMigration.version : 0;
    const migrationToRollback = migrations.find(
      (migration) => migration.version === currentVersion
    );

    if (!migrationToRollback) {
      log(
        chalk.green('No migrations have been run, so nothing to rollback to.')
      );
      return Promise.resolve();
    }

    log('Rolling back migration', migrationToRollback.filename);
    await migrate(migrationToRollback, 'down');
    await updateCurrentVersion(updatedVersion);
  }
}

const queryWithLog = (sql: string) => {
  log(chalk.yellow(sql));
  return postgres.query(sql);
};

function migrate(migration: Migration, direction: 'up' | 'down') {
  const migrator = require(migration.filename);

  if (!migrator.up || !migrator.down) {
    throw new Error(
      'Migrations must export both an up() and a down() function.'
    );
  }

  return Promise.resolve(migrator[direction](queryWithLog));
}

function updateCurrentVersion(version: number) {
  return postgres.query(
    `INSERT INTO ${migrationTableName} (version, run_at) VALUES ($1, $2)`,
    [version, new Date()]
  );
}

function getCurrentVersion() {
  return postgres
    .query<Pick<Migration, 'version'>>(
      `SELECT version FROM ${migrationTableName} ORDER BY run_at DESC LIMIT 1`
    )
    .then((result) => (result[0] ? result[0].version : 0));
}

function notNullOrUndefined<T>(x: T | null | undefined): x is T {
  return x != null;
}

async function getMigrations() {
  const files = await readdir(pathToMigrations);
  return (files || [])
    .map((filename) => filename.match(filenameRegExp))
    .filter(notNullOrUndefined)
    .map(([filename, version, name]) => ({
      filename: path.join(pathToMigrations, filename),
      version: parseInt(version, 10),
      name,
    }))
    .sort((a, b) => a.version - b.version);
}

function getPreviousMigrations(
  migrations: Array<Migration>,
  currentVersion: number
) {
  const reversedMigrations = migrations.reverse();
  return reversedMigrations.filter(
    (migration) => migration.version < currentVersion
  );
}

function getPendingMigrations(
  migrations: Array<Migration>,
  currentVersion: number
) {
  return migrations.filter((migration) => migration.version > currentVersion);
}

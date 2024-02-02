import { promises as fs } from 'node:fs';
import * as path from 'node:path';

import chalk from 'chalk';
import meow from 'meow';

import { type Connection, createPostgres } from './postgres.js';

interface Migration {
  name: string;
  filename: string;
  version: number;
}

type MigrationAction = 'up' | 'down' | 'init' | 'create';

interface MigrationFileAPI {
  useTransaction?: boolean;
  up(fn: any): Promise<void> | Promise<void> | string | undefined;
  down(fn: any): Promise<string> | Promise<void> | string | undefined;
}

export async function cli() {
  const cli = meow(
    `
Usage
  $ migrate init
  $ migrate up
  $ migrate down
  $ migrate create <name> [--typescript]
`,
    {
      description: 'PostgreSQL migration tool',
      importMeta: import.meta,
    },
  );

  let exitCode = 0;
  try {
    exitCode = await runCli(
      cli.input,
      cli.flags,
      /* c8 ignore next 2 */
      () => cli.showHelp(),
    );
  } catch (error: any) {
    if (error instanceof CliError) {
      exitCode = error.code;
    }
  } finally {
    process.exit(exitCode);
  }
}

class CliError extends Error {
  constructor(
    message: string,
    public code: number,
  ) {
    super(message);
    this.code = code;
  }
}

export async function runCli(
  input: string[],
  flags: Record<string, any>,
  showHelp?: () => void,
): Promise<number> {
  const verbose = !flags.silent;

  const args = input.slice();
  const action = args.shift();

  function isValidAction(
    action: string | null | undefined,
  ): action is MigrationAction {
    return action != null && ['init', 'up', 'down', 'create'].includes(action);
  }

  const migrator = new Migrator({ verbose });

  async function run(action: string | undefined, ...args: string[]) {
    try {
      if (!isValidAction(action)) {
        showHelp?.();
        throw new CliError(`Invalid action ${action}`, 2);
      }

      switch (action) {
        case 'up':
        case 'down':
          await migrator.runMigrations(action);
          break;

        case 'init': {
          const created = await migrator.init();
          if (created) {
            migrator.log(
              chalk.green('Migrations table was successfully setup.'),
            );
          } else {
            migrator.log(chalk.green('Migrations table already existing.'));
          }
          break;
        }

        case 'create': {
          const createdMigration = await migrator.create(
            args[0],
            flags.typescript ? 'ts' : 'sql',
          );
          migrator.log(chalk.green('Created migration', createdMigration));
          break;
        }
      }
      return 0;
    } catch (error: any) {
      console.error(chalk.red(error.message));
      throw new CliError(error.message, 1);
    }
  }

  return run(action, ...args);
}

export interface MigratorOptions {
  postgres?: ReturnType<typeof createPostgres>;
  migrationTableName?: string;
  verbose?: boolean;
  pathToMigrations?: string;
}

export class Migrator {
  private postgres: ReturnType<typeof createPostgres>;
  private migrationTableName: string;
  private pathToMigrations: string;
  private filenameRegExp = /(\d+)_(.*)\.(js|ts|mjs|mts|sql)/;
  private verbose: boolean;

  constructor({
    postgres = createPostgres(),
    pathToMigrations = path.resolve(process.cwd(), 'db', 'migrations'),
    migrationTableName = 'migrations',
    verbose = true,
  }: MigratorOptions = {}) {
    this.postgres = postgres;
    this.pathToMigrations = pathToMigrations;
    this.migrationTableName = migrationTableName;
    this.verbose = verbose;
  }

  async init() {
    if (await this.isInstalled()) {
      return false;
    }

    await fs.mkdir(this.pathToMigrations, { recursive: true });
    await this.postgres.query(`
      CREATE TABLE IF NOT EXISTS ${this.migrationTableName} (
        id serial PRIMARY KEY,
        version int NOT NULL,
        run_at timestamp NOT NULL
      );
    `);

    return true;
  }

  async isInstalled() {
    try {
      await this.postgres.query(`SELECT * FROM ${this.migrationTableName}`);
      await fs.stat(this.pathToMigrations);
      return true;
    } catch (error: any) {
      return false;
    }
  }

  async create(name: string | null | undefined, format: 'ts' | 'sql' = 'sql') {
    if (!name) {
      throw new Error('Missing positional argument <name>');
    }

    const existingMigrations = await this.getMigrations();
    const lastVersion = existingMigrations.length
      ? existingMigrations[existingMigrations.length - 1].version
      : 0;

    const filename = path.join(
      this.pathToMigrations,
      `${lastVersion + 1}_${name}.${format}`,
    );

    const getTemplate = () => {
      switch (format) {
        case 'sql':
          return `-- Migration ${name} created ${new Date()}\n\nSELECT 1;\n\n-- ROLLBACK --\n\nSELECT 1;\n`;
        case 'ts':
          return `// Migration ${name} created ${new Date()}\n\nexport function up(query: any) {}\n\nexport function down(query: any) {}\n`;
      }
    };

    await fs.writeFile(filename, getTemplate());
    return filename;
  }

  async runMigrations(direction: 'up' | 'down') {
    if (direction !== 'up' && direction !== 'down') {
      throw new Error('Only up and down are supported.');
    }

    if (!(await this.isInstalled())) {
      await this.init();
    }

    const migrations = await this.getMigrations();
    const currentVersion = await this.getCurrentVersion();
    return this.executeMigration(migrations, currentVersion, direction);
  }

  log(...args: any[]) {
    if (this.verbose) {
      console.log(...args);
    }
  }

  async executeMigration(
    migrations: Migration[],
    currentVersion: number,
    direction: 'up' | 'down',
  ) {
    if (direction === 'up') {
      const pendingMigrations = this.getPendingMigrations(
        migrations,
        currentVersion,
      );

      if (!pendingMigrations.length) {
        this.log(chalk.green('No pending migrations'));
        return currentVersion;
      }

      for (const migration of pendingMigrations) {
        this.log('Running migration', migration.filename);

        const migrator = await this.readMigrationFile(migration.filename);

        if (migrator.useTransaction !== false) {
          await this.postgres.transaction(async (tx) => {
            await this.migrate(tx, migrator, direction);
            await this.updateCurrentVersion(tx, migration.version);
          });
        } else {
          await this.postgres.withConnection(async (tx) => {
            await this.migrate(tx, migrator, direction);
            await this.updateCurrentVersion(tx, migration.version);
          });
        }
      }

      this.log(chalk.green('Done!'));
      return await this.getCurrentVersion();
    } else if (direction === 'down') {
      const previousMigrations = this.getPreviousMigrations(
        migrations,
        currentVersion,
      );
      const previousMigration = previousMigrations[0];
      const updatedVersion = previousMigration ? previousMigration.version : 0;
      const migrationToRollback = migrations.find(
        (migration) => migration.version === currentVersion,
      );

      if (!migrationToRollback) {
        this.log(
          chalk.green(
            'No migrations have been run, so nothing to rollback to.',
          ),
        );
        return currentVersion;
      }

      this.log('Rolling back migration', migrationToRollback.filename);

      const migrator = await this.readMigrationFile(
        migrationToRollback.filename,
      );

      if (migrator.useTransaction !== false) {
        await this.postgres.transaction(async (tx) => {
          await this.migrate(tx, migrator, 'down');
          await this.updateCurrentVersion(tx, updatedVersion);
        });
      } else {
        await this.postgres.withConnection(async (tx) => {
          await this.migrate(tx, migrator, 'down');
          await this.updateCurrentVersion(tx, updatedVersion);
        });
      }

      return await this.getCurrentVersion();
      /* c8 ignore next 2 */
    }
    throw new Error(`Invalid direction ${direction}`);
  }

  async readMigrationFile(filename: string): Promise<MigrationFileAPI> {
    if (!filename.endsWith('.sql')) {
      return import(filename);
    }

    const content = await fs.readFile(filename, 'utf-8');
    const [up, down] = content.split(/[-\s]+ROLLBACK[-\s]+/i);

    return {
      useTransaction: !/[-\s]+NO[\s]*TRANSACTION[-\s]+/i.test(content),
      up() {
        return up.trim();
      },
      down() {
        return (down || '').trim();
      },
    };
  }

  async migrate(
    connection: Connection,
    migrator: MigrationFileAPI,
    direction: 'up' | 'down',
  ) {
    try {
      const queryWithLog = (sql: string) => {
        this.log(chalk.yellow(sql.toString()));
        return connection.query(sql);
      };

      const returnValue = await migrator[direction](
        queryWithLog.bind(connection),
      );

      if (typeof returnValue === 'string') {
        if (returnValue !== '') {
          await queryWithLog(returnValue);
        }
      } else {
        await returnValue;
      }
      /* c8 ignore next 3 */
    } catch (error: any) {
      throw new Error(`Migration failed: ${error.message}`);
    }
  }

  updateCurrentVersion(connection: Connection, version: number) {
    return connection.query(
      `INSERT INTO ${this.migrationTableName} (version, run_at) VALUES ($1, $2)`,
      [version, new Date()],
    );
  }

  async getCurrentVersion() {
    const result = await this.postgres.first<Pick<Migration, 'version'>>(
      `SELECT version FROM ${this.migrationTableName} ORDER BY run_at DESC LIMIT 1`,
    );

    return result ? result.version : 0;
  }

  async getMigrations() {
    const files = await fs.readdir(this.pathToMigrations);
    return files
      .map((filename) => filename.match(this.filenameRegExp))
      .filter(notNullOrUndefined)
      .map(([filename, version, name]) => ({
        filename: path.join(this.pathToMigrations, filename),
        version: parseInt(version, 10),
        name,
      }))
      .sort((a, b) => a.version - b.version);
  }

  getPreviousMigrations(migrations: Migration[], currentVersion: number) {
    const reversedMigrations = migrations.reverse();
    return reversedMigrations.filter(
      (migration) => migration.version < currentVersion,
    );
  }

  getPendingMigrations(migrations: Migration[], currentVersion: number) {
    return migrations.filter((migration) => migration.version > currentVersion);
  }
}

function notNullOrUndefined<T>(x: T | null | undefined): x is T {
  return x != null;
}

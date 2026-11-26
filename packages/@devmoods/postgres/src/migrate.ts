import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

import chalk from 'chalk';
import { type Command } from 'commander';

import {
  createPostgres,
  escapePostgresIdentifier,
  type QueryValue,
} from './postgres.js';
import { formatSql, sql, SqlStatement } from './sql.js';

interface Migration {
  name: string;
  filename: string;
  version: number;
}

/**
 * The function given to `up` and `down` in a TypeScript migration.
 */
export type MigrationQuery = (
  statement: string | SqlStatement,
  values?: QueryValue[],
) => Promise<unknown>;

interface MigrationFileAPI {
  useTransaction?: boolean;
  // Either run the queries with `query`, or return the SQL to run.
  up(query: MigrationQuery): unknown;
  down(query: MigrationQuery): unknown;
}

// A marker is a line of its own, like `-- ROLLBACK --`. The words can also
// be part of a comment or the SQL itself, and must not be read as a marker there.
const rollbackMarker = /^[-\t ]*ROLLBACK[-\t ]*\r?$/im;
const noTransactionMarker = /^[-\t ]*NO[\t ]*TRANSACTION[-\t ]*\r?$/im;

export interface MigratorOptions {
  postgres?: ReturnType<typeof createPostgres>;
  migrationTableName?: string;
  verbose?: boolean;
  pathToMigrations?: string;
}

export class Migrator {
  postgres: ReturnType<typeof createPostgres>;
  migrationTableName: string;
  pathToMigrations: string;
  filenameRegExp = /^(\d+)_(.+)\.(js|ts|mjs|mts|sql)$/;
  verbose: boolean;

  constructor({
    postgres = createPostgres({ onLogStatement: () => {} }),
    pathToMigrations = path.resolve(process.cwd(), 'db', 'migrations'),
    migrationTableName = 'migrations',
    verbose = true,
  }: MigratorOptions = {}) {
    this.postgres = postgres;
    this.pathToMigrations = pathToMigrations;
    this.migrationTableName = migrationTableName;
    this.verbose = verbose;
  }

  end() {
    return this.postgres.end();
  }

  async init() {
    if (await this.isInstalled()) {
      return false;
    }

    await fs.mkdir(this.pathToMigrations, { recursive: true });
    await this.postgres.query(sql`
      CREATE TABLE IF NOT EXISTS ${sql.identifier(this.migrationTableName)} (
        id bigserial PRIMARY KEY,
        version int NOT NULL,
        run_at timestamp with time zone NOT NULL
      );
    `);

    return true;
  }

  async isInstalled() {
    // Use to_regclass so checking for a missing table does not raise 42P01
    // (which would abort an active transaction), while still surfacing real DB
    // errors like connection failures.
    const { exists } = await this.postgres.get<{ exists: boolean }>(
      sql`SELECT to_regclass(${escapePostgresIdentifier(this.migrationTableName)}) IS NOT NULL AS exists`,
    );
    if (!exists) {
      return false;
    }

    try {
      await fs.stat(this.pathToMigrations);
      return true;
    } catch (error: any) {
      if (error?.code === 'ENOENT') {
        return false;
      }
      throw error;
    }
  }

  async create(name: string | null | undefined, format: 'ts' | 'sql' = 'sql') {
    if (!name) {
      throw new Error('Missing positional argument <name>');
    }

    if (!(await this.isInstalled())) {
      await this.init();
    }

    const existingMigrations = await this.getMigrations();
    const lastVersion = existingMigrations.length
      ? existingMigrations[existingMigrations.length - 1].version
      : 0;

    const filename = path.join(
      this.pathToMigrations,
      `${String(lastVersion + 1).padStart(4, '0')}_${name}.${format}`,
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

    return this.postgres.advisoryLock(
      'migration-lock',
      { timeout: 0 },
      async () => {
        if (!(await this.isInstalled())) {
          await this.init();
        }

        const migrations = await this.getMigrations();
        const currentVersion = await this.getCurrentVersion();
        return this.executeMigration(migrations, currentVersion, direction);
      },
    );
  }

  log(...args: any[]) {
    /* v8 ignore next -- @preserve */
    if (this.verbose) {
      // oxlint-disable-next-line no-console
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

        await this.runMigration(migrator, direction, migration.version);
      }

      this.log(chalk.green('Done!'));
      return await this.getCurrentVersion();
    } else {
      const previousMigrations = this.getPreviousMigrations(
        migrations,
        currentVersion,
      );

      const previousMigration = previousMigrations[0];
      const updatedVersion = previousMigration ? previousMigration.version : 0;
      if (currentVersion === 0) {
        this.log(
          chalk.green(
            'No migrations have been run, so nothing to rollback to.',
          ),
        );
        return currentVersion;
      }

      const migrationToRollback = migrations.find(
        (migration) => migration.version === currentVersion,
      );

      if (!migrationToRollback) {
        throw new Error(
          `Migration file for current version ${currentVersion} was not found`,
        );
      }

      this.log('Rolling back migration', migrationToRollback.filename);

      const migrator = await this.readMigrationFile(
        migrationToRollback.filename,
      );

      await this.runMigration(migrator, 'down', updatedVersion);

      return await this.getCurrentVersion();
    }
  }

  /**
   * Run one migration and store the version it leaves the database at.
   */
  async runMigration(
    migrator: MigrationFileAPI,
    direction: 'up' | 'down',
    version: number,
  ) {
    const run = async () => {
      await this.migrate(migrator, direction);
      await this.updateCurrentVersion(version);
    };

    if (migrator.useTransaction !== false) {
      await this.postgres.transaction(run);
    } else {
      await run();
    }
  }

  async readMigrationFile(filename: string): Promise<MigrationFileAPI> {
    if (!filename.endsWith('.sql')) {
      // A plain absolute path is not a valid import specifier on Windows.
      return import(pathToFileURL(filename).href);
    }

    const content = await fs.readFile(filename, 'utf-8');
    const parts = content.split(rollbackMarker);
    if (parts.length > 2) {
      throw new Error(
        `Migration "${filename}" contains multiple ROLLBACK markers`,
      );
    }
    const [up, down] = parts;

    return {
      useTransaction: !noTransactionMarker.test(content),
      up() {
        return up.trim();
      },
      down() {
        return (down || '').trim();
      },
    };
  }

  async migrate(migrator: MigrationFileAPI, direction: 'up' | 'down') {
    try {
      const fn = migrator[direction];
      if (typeof fn !== 'function') {
        throw new Error(`Migration does not export a "${direction}" function`);
      }

      const queryWithLog: MigrationQuery = (statement, values) => {
        this.log(chalk.yellow(formatSql(statement)));
        return this.postgres.query(statement, values);
      };

      const returnValue = await fn(queryWithLog);

      if (typeof returnValue === 'string') {
        if (returnValue !== '') {
          await queryWithLog(returnValue);
        }
      } else if (returnValue instanceof SqlStatement) {
        if (returnValue.text.trim() !== '') {
          await queryWithLog(returnValue);
        }
      } else {
        await returnValue;
      }
    } catch (error: any) {
      throw new Error(`Migration failed: ${error.message}`, { cause: error });
    }
  }

  updateCurrentVersion(version: number) {
    return this.postgres.query(
      sql`INSERT INTO ${sql.identifier(this.migrationTableName)} (version, run_at) VALUES (${version}, ${new Date()})`,
    );
  }

  async getCurrentVersion() {
    // The newest row is the current version. `run_at` can not be used for
    // this: it comes from the clock of the machine that ran the migration, and
    // two migrations can finish within the same millisecond.
    const result = await this.postgres.first<Pick<Migration, 'version'>>(
      sql`SELECT version FROM ${sql.identifier(this.migrationTableName)} ORDER BY id DESC LIMIT 1`,
    );

    return result ? result.version : 0;
  }

  async getMigrations() {
    const files = await fs.readdir(this.pathToMigrations);
    const migrations = files
      .map((filename) => filename.match(this.filenameRegExp))
      .filter(notNullOrUndefined)
      .map(([filename, versionStr, name]) => {
        const version = parseInt(versionStr, 10);
        if (version < 1 || version > 2147483647) {
          throw new Error(
            `Invalid migration version ${version} in "${filename}": version must be between 1 and 2147483647`,
          );
        }
        return {
          filename: path.join(this.pathToMigrations, filename),
          version,
          name,
        };
      })
      .sort(
        (a, b) => a.version - b.version || a.filename.localeCompare(b.filename),
      );

    for (let i = 1; i < migrations.length; i++) {
      const previous = migrations[i - 1]!;
      const current = migrations[i]!;
      if (previous.version === current.version) {
        throw new Error(
          `Duplicate migration version ${current.version}: "${path.basename(previous.filename)}" and "${path.basename(current.filename)}"`,
        );
      }
    }

    return migrations;
  }

  getPreviousMigrations(migrations: Migration[], currentVersion: number) {
    return migrations
      .filter((migration) => migration.version < currentVersion)
      .reverse();
  }

  getPendingMigrations(migrations: Migration[], currentVersion: number) {
    return migrations.filter((migration) => migration.version > currentVersion);
  }
}

function notNullOrUndefined<T>(x: T | null | undefined): x is T {
  return x != null;
}

// CLI interface for integration with express-extras
export interface PostgresCLI {
  wrap(
    action: (...args: any[]) => void | Promise<void>,
  ): (...args: any[]) => Promise<void>;
}

export const asCli = (command: Command, cli: PostgresCLI) => {
  command.command('up').action(
    cli.wrap(async () => {
      const migrator = new Migrator();
      try {
        await migrator.runMigrations('up');
      } finally {
        await migrator.end();
      }
    }),
  );

  command.command('down').action(
    cli.wrap(async () => {
      const migrator = new Migrator();
      try {
        await migrator.runMigrations('down');
      } finally {
        await migrator.end();
      }
    }),
  );

  command.command('init').action(
    cli.wrap(async () => {
      const migrator = new Migrator();

      try {
        const created = await migrator.init();
        /* v8 ignore next -- @preserve */
        if (created) {
          // oxlint-disable-next-line no-console
          console.log('Migrations table was successfully setup.');
        } else {
          // oxlint-disable-next-line no-console
          console.log('Migrations table already existing.');
        }
        /* c8 ignore end */
      } finally {
        await migrator.end();
      }
    }),
  );

  command
    .command('create')
    .argument('<string>', 'name of migration')
    .option('--typescript', 'use typescript')
    .action(
      cli.wrap(async (name: string, flags: { typescript: boolean }) => {
        const migrator = new Migrator();
        try {
          const createdMigration = await migrator.create(
            name,
            flags.typescript ? 'ts' : 'sql',
          );
          // oxlint-disable-next-line no-console
          console.log('Created migration', createdMigration);
        } finally {
          await migrator.end();
        }
      }),
    );
};

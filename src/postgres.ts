import pg, {
  type PoolClient,
  type PoolConfig,
  type QueryResult,
  type QueryResultRow,
} from 'pg';

import { config } from './config.js';
import { formatSql, type SqlStatement } from './sql.js';
import { startTimer } from './utils.js';

export const escapePostgresIdentifier = pg.escapeIdentifier;
export const escapePostgresLiteral = pg.escapeLiteral;

export interface PostgresOptions extends PoolConfig, ConnectionOptions {
  onError?: (error: Error, client: any) => void;
  url?: PoolConfig['connectionString'];
}

export class DoesNotExistError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DoesNotExistError';
  }
}

export class MultipleRowsReturnedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MultipleRowsReturnedError';
  }
}

export class IntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IntegrityError';
  }
}

type Value = null | string | number | Date;

export interface ConnectionOptions {
  onLogStatement?: (
    statement: SqlStatement | string,
    values: unknown[] | undefined,
    duration: number,
  ) => void;
}

export class Connection {
  client: PoolClient;
  constructor(
    client: PoolClient,
    private options: ConnectionOptions,
  ) {
    this.client = client;
  }

  private onLogStatement(
    text: string | SqlStatement,
    values: unknown[] | undefined,
    duration: number,
  ) {
    if (this.options.onLogStatement) {
      return this.options.onLogStatement(text, values, duration);
    }

    if (config.value.LOG_SQL) {
      console.log(
        `\n${formatSql(text)}\n\nValues: ${JSON.stringify(values)}\nDuration: ${duration}ms\n`,
      );
    }
  }

  async query<T extends QueryResultRow>(
    text: string | SqlStatement,
    values?: Value[],
  ): Promise<QueryResult<T>> {
    const timer = startTimer();
    try {
      return await this.client.query(text, values);
    } catch (error: any) {
      if (error.code && error.code === '23505') {
        throw new IntegrityError(`${error.message}: ${error.detail}`);
      }
      throw error;
    } finally {
      this.onLogStatement?.(text, values, timer.getDuration());
    }
  }

  async all<T extends QueryResultRow>(
    text: string | SqlStatement,
    values?: Value[],
  ): Promise<T[]> {
    const result = await this.query<T>(text, values);
    if (result.rows) {
      return result.rows;
      /* c8 ignore next 2*/
    }
    return [];
  }

  async insert<T extends QueryResultRow>(
    text: string | SqlStatement,
    values?: Value[],
  ): Promise<QueryResult<T>> {
    return await this.query(text, values);
  }

  async first<T extends QueryResultRow>(
    text: string | SqlStatement,
    values?: Value[],
  ): Promise<T | null> {
    const result = await this.query<T>(text, values);
    return result.rows && result.rows.length ? result.rows[0] : null;
  }

  async get<T extends QueryResultRow>(
    text: string | SqlStatement,
    values?: Value[],
  ): Promise<T> {
    const result = await this.query<T>(text, values);
    if (result.rowCount === 0) {
      throw new DoesNotExistError('Row matching query not found');
    }

    if (result.rowCount! > 1) {
      throw new MultipleRowsReturnedError(
        `Call to postgres.get() returned ${result.rowCount} rows. Expected 1.`,
      );
    }

    return result.rows[0];
  }
}

export class Transaction extends Connection {}

/**
 * Create a new Postgres connection pool with
 * conveience methods for executing queries using
 * one of the available connections.
 *
 * @param config
 */
export function createPostgres({
  onError,
  url = config.value.POSTGRES_URL,
  ...postgresOptions
}: PostgresOptions = {}) {
  const pool = new pg.Pool({ connectionString: url, ...postgresOptions });

  pool.on('error', (e, client) => {
    onError?.(e, client);
  });

  async function withConnection<T>(
    callback: (connection: Connection) => Promise<T>,
  ) {
    const client = await pool.connect();
    try {
      const result = await callback(
        new Connection(client, {
          onLogStatement: postgresOptions.onLogStatement,
        }),
      );
      return result;
    } finally {
      client.release();
    }
  }

  /**
   * Wipe the database schema
   */
  async function clear(force = false) {
    if (!force) {
      return;
    }

    return withConnection(async (connection) => {
      await connection.query('DROP SCHEMA public CASCADE');
      await connection.query(`CREATE SCHEMA public`);
    });
  }

  /**
   * Run queries inside a BEGIN, COMMIT / ROLLBACK transaction.
   */
  async function transaction<T>(
    callback: (connection: Transaction) => Promise<T> | T,
  ) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await callback(
        new Transaction(client, {
          onLogStatement: postgresOptions.onLogStatement,
        }),
      );
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
      /* c8 ignore next 3 */
    } finally {
      client.release();
    }
  }

  const query: Connection['query'] = async (...args) => {
    return await withConnection(async (connection) => {
      return connection.query(...args);
    });
  };

  const insert: Connection['insert'] = async (...args) => {
    return await withConnection(async (connection) => {
      return connection.insert(...args);
    });
  };

  const first: Connection['first'] = async (...args) => {
    return await withConnection(async (connection) => {
      return connection.first(...args);
    });
  };

  const all: Connection['all'] = async (...args) => {
    return await withConnection(async (connection) => {
      return connection.all(...args);
    });
  };

  const get: Connection['get'] = async (...args) => {
    return await withConnection(async (connection) => {
      return connection.get(...args);
    });
  };

  return {
    insert,
    query,
    first,
    all,
    get,
    withConnection,
    transaction,
    instance: pool,
    clear,
    end() {
      return pool.end();
    },
  };
}

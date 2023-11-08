import pg, {
  type PoolClient,
  type PoolConfig,
  type QueryResult,
  type QueryResultRow,
} from 'pg';
import { SQL, type SQLStatement } from 'sql-template-strings';

import { readEnv } from './utils.js';

export interface PostgresOptions extends PoolConfig {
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

export class Connection {
  client: PoolClient;
  constructor(client: PoolClient) {
    this.client = client;
  }

  async query<T extends QueryResultRow>(
    text: string | SQLStatement,
    values?: Value[],
  ): Promise<QueryResult<T>> {
    try {
      return await this.client.query(text, values);
    } catch (error: any) {
      if (error.code && error.code === '23505') {
        throw new IntegrityError(`${error.message}: ${error.detail}`);
      }
      throw error;
    }
  }

  async all<T>(text: string | SQLStatement, values?: Value[]): Promise<T[]> {
    const result = await this.client.query(text, values);
    if (result.rows) {
      return result.rows as T[];
      /* c8 ignore next 2*/
    }
    return [];
  }

  async insert<T extends QueryResultRow>(
    text: string | SQLStatement,
    values?: Value[],
  ): Promise<QueryResult<T>> {
    return await this.query(text, values);
  }

  async first<T>(
    text: string | SQLStatement,
    values?: Value[],
  ): Promise<T | null> {
    const result = await this.client.query(text, values);
    return result.rows && result.rows.length ? result.rows[0] : null;
  }

  async get<T>(text: string | SQLStatement, values?: Value[]): Promise<T> {
    const result = await this.client.query(text, values);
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
  url = readEnv('POSTGRES_URL'),
  ...config
}: PostgresOptions = {}) {
  // eslint-disable-next-line import/no-named-as-default-member
  const pool = new pg.Pool({ connectionString: url, ...config });

  if (onError) {
    pool.on('error', onError);
  }

  async function withConnection<T>(
    callback: (connection: Connection) => Promise<T>,
  ) {
    const client = await pool.connect();
    try {
      const result = await callback(new Connection(client));
      return result;
    } finally {
      client.release();
    }
  }

  /**
   * Wipe the database schema
   */
  async function clear(force = false) {
    if (!force) return;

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
      const result = await callback(new Transaction(client));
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

export const sql = SQL;

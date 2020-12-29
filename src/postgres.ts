import { Pool, PoolConfig } from 'pg';
import { SQL, SQLStatement } from 'sql-template-strings';

export interface PostgresOptions extends PoolConfig {
  onError?: (error: Error, client: any) => void;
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

/**
 * Create a new Postgres connection pool with
 * conveience methods for executing queries using
 * one of the available connections.
 *
 * @param config
 */
export function createPostgres({
  onError = () => {},
  ...config
}: PostgresOptions = {}) {
  const pool = new Pool(config);
  pool.on('error', onError);

  const defaultQuery = pool.query.bind(pool);

  async function withConnection(
    callback: (query: ReturnType<typeof makeQueryFunctions>) => Promise<void>
  ) {
    const client = await pool.connect();
    try {
      const result = await callback(
        makeQueryFunctions(client.query.bind(client))
      );
      return result;
    } catch (error) {
      throw error;
    } finally {
      client.release();
    }
  }

  type QueryFunction = typeof pool.query;
  type QueryOptions = { query: QueryFunction };

  function makeQueryFunctions(defaultQuery: QueryFunction) {
    async function all<T>(
      text: string | SQLStatement,
      values?: (null | string | number | Date)[],
      options: QueryOptions = { query: defaultQuery }
    ): Promise<T[]> {
      const result = await options.query(text, values);
      if (result.rows) {
        return result.rows as T[];
      }
      return [];
    }

    async function first<T>(
      text: string | SQLStatement,
      values?: (null | string | number | Date)[],
      options: QueryOptions = { query: defaultQuery }
    ): Promise<T | null> {
      const result = await options.query(text, values);
      return result.rows && result.rows.length ? result.rows[0] : null;
    }

    async function get<T>(
      text: string | SQLStatement,
      values?: (null | string | number | Date)[],
      options: QueryOptions = { query: defaultQuery }
    ): Promise<T> {
      const result = await options.query(text, values);
      if (result.rowCount === 0) {
        throw new DoesNotExistError('Row matching query not found');
      }
      if (result.rowCount > 1) {
        throw new MultipleRowsReturnedError(
          `Call to postgres.get() returned ${result.rowCount} rows. Expected 1.`
        );
      }
      return result.rows[0];
    }

    return { query: defaultQuery, first, all, get, insert: first };
  }

  /**
   * Wipe the database schema
   */
  async function clear(force = false) {
    if (!force) return;

    return withConnection(async ({ query }) => {
      await query('DROP SCHEMA public CASCADE');
      await query(`CREATE SCHEMA public`);
    });
  }

  /**
   * Run queries inside a BEGIN, COMMIT / ROLLBACK transaction.
   */
  async function transaction<T>(
    callback: (query: ReturnType<typeof makeQueryFunctions>) => Promise<T> | T
  ) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await callback(
        makeQueryFunctions(client.query.bind(client))
      );
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  return {
    ...makeQueryFunctions(defaultQuery),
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

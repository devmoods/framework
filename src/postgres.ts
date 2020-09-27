import { Pool, PoolConfig, QueryResult } from 'pg';
import { SQL, SQLStatement } from 'sql-template-strings';

export interface PostgresOptions extends PoolConfig {
  onError?: (error: Error, client: any) => void;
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

  async function withConnection(
    callback: (
      query: (text: string, values?: unknown[]) => Promise<QueryResult<any>>
    ) => Promise<void>
  ) {
    const client = await pool.connect();
    try {
      const result = await callback(client.query.bind(client));
      return result;
    } catch (error) {
      throw error;
    } finally {
      client.release();
    }
  }

  async function query<T>(
    text: string | SQLStatement,
    values?: (null | string | number | Date)[]
  ): Promise<T[]> {
    const result = await pool.query(text, values);
    if (result.rows) {
      return result.rows as T[];
    }
    return [];
  }

  async function first<T>(
    text: string | SQLStatement,
    values?: (null | string | number | Date)[]
  ): Promise<T | null> {
    const result = await pool.query(text, values);
    return result.rows && result.rows.length ? result.rows[0] : null;
  }

  /**
   * Wipe the database schema
   */
  async function clear(force = false) {
    if (!force) return;

    return withConnection(async (query) => {
      await query('DROP SCHEMA public CASCADE');
      await query(`CREATE SCHEMA public`);
    });
  }

  /**
   * Run queries inside a BEGIN, COMMIT / ROLLBACK transaction.
   */
  async function transaction(
    callback: (
      query: (text: string, values?: unknown[]) => Promise<QueryResult<any>>
    ) => Promise<void> | void
  ) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await callback(client.query.bind(client));
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  return {
    withConnection,
    query,
    first,
    insert: first,
    instance: pool,
    clear,
    transaction,
    end() {
      return pool.end();
    },
  };
}

export const sql = SQL;

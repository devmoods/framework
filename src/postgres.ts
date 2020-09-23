import { Pool, PoolConfig, QueryResult } from 'pg';
import { SQL, SQLStatement } from 'sql-template-strings';

export interface PostgresOptions extends PoolConfig {
  onError: (error: Error, client: any) => void;
}

/**
 * Create a new Postgres connection pool with
 * conveience methods for executing queries using
 * one of the available connections.
 *
 * @param config
 */
export function createPostgres({ onError, ...config }: PostgresOptions) {
  const poolConfig = {
    user: process.env.PGUSER,
    ...config,
  };

  const pool = new Pool(poolConfig);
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
    const rows = await query<T>(text, values);
    return rows.length ? rows[0] : null;
  }

  async function clear(force = false) {
    if (!force) return;

    return withConnection(async (query) => {
      await query('DROP SCHEMA public CASCADE');
      await query(`CREATE SCHEMA public`);
    });
  }

  async function transaction(
    callback: (
      query: (text: string, values?: unknown[]) => Promise<QueryResult<any>>
    ) => Promise<void> | void
  ) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await callback(client.query.bind(client));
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

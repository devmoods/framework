import { Pool, PoolConfig, QueryResult } from 'pg';
import { SQLStatement, SQL } from 'sql-template-strings';

type PostgresOptions = PoolConfig & {
  onError: (error: Error, client: any) => void;
};

export function createPostgres(config: PostgresOptions) {
  const pool = new Pool(config);
  pool.on('error', config.onError);

  async function withConnection(
    callback: (
      query: (text: string, values?: unknown[]) => QueryResult<any>
    ) => Promise<QueryResult<any>[]>
  ) {
    const client = await pool.connect();
    try {
      const result = await callback(client.query);
      client.release();
      return result;
    } catch (error) {
      client.release();
      throw error;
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

  return {
    withConnection,
    query,
    first,
    insert: first,
    instance: pool,
    end() {
      return pool.end();
    },
  };
}

export const sql = SQL;

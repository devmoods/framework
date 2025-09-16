import { AsyncLocalStorage } from 'node:async_hooks';

import { startTimer } from '@devmoods/observability';
import { type RequestHandler } from 'express';
import pg, {
  type Pool,
  type PoolClient,
  type PoolConfig,
  type QueryResult,
  type QueryResultRow,
} from 'pg';

import { config } from './config.js';
import { formatSql, type SqlStatement } from './sql.js';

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

export interface TransactionContext {
  connection: Connection;
  savepoints: string[];
  isCommitted: boolean;
  isRolledBack: boolean;
}

export const transactionStorage = new AsyncLocalStorage<TransactionContext>();

export class Connection {
  client: PoolClient;
  options: ConnectionOptions;

  constructor(client: PoolClient, options: ConnectionOptions) {
    this.client = client;
    this.options = options;
  }

  private logStatement(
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
      this.logStatement?.(text, values, timer.getDuration());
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

export class Transaction extends Connection {
  savepoints: string[] = [];
  isCommitted = false;
  isRolledBack = false;

  async createSavepoint(): Promise<string> {
    const savepointName = `sp_${this.savepoints.length + 1}`;
    await this.query(`SAVEPOINT ${savepointName}`);
    this.savepoints.push(savepointName);
    return savepointName;
  }

  async rollbackToSavepoint(savepointName: string): Promise<void> {
    await this.query(`ROLLBACK TO SAVEPOINT ${savepointName}`);
  }

  async releaseSavepoint(savepointName: string): Promise<void> {
    await this.query(`RELEASE SAVEPOINT ${savepointName}`);
    const index = this.savepoints.indexOf(savepointName);
    if (index !== -1) {
      this.savepoints.splice(index, 1);
    }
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
  onError,
  url = config.value.POSTGRES_URL,
  ...postgresOptions
}: PostgresOptions = {}) {
  const pools = new Map<string, Pool>();

  // Storage for injecting different postgres instances (useful for tests)
  const poolStorage = new AsyncLocalStorage<Pool>();

  function createPool(connectionString: string) {
    let pool = pools.get(connectionString);
    if (pool) {
      return pool;
    }
    pool = new pg.Pool({ connectionString, ...postgresOptions });
    pools.set(connectionString, pool);
    return pool;
  }

  /**
   * Get the current postgres instance from context or default
   */
  function getCurrentPool(): Pool {
    const contextPostgres = poolStorage.getStore();
    return contextPostgres || createPool(url);
  }

  async function withConnection<T>(
    callback: (connection: Connection) => Promise<T>,
  ) {
    // Check if we're already in a transaction context
    const txContext = transactionStorage.getStore();
    if (txContext) {
      return callback(txContext.connection);
    }

    const client = await getCurrentPool().connect();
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
   * Supports nested transactions using SAVEPOINT.
   */
  async function transaction<T>(callback: () => Promise<T> | T) {
    // Check if we're already in a transaction context
    const existingTxContext = transactionStorage.getStore();

    if (existingTxContext) {
      // We're already in a transaction, create a savepoint for nested transaction
      const txConnection = existingTxContext.connection as Transaction;
      const savepointName = await txConnection.createSavepoint();

      try {
        const result = await callback();
        await txConnection.releaseSavepoint(savepointName);
        return result;
      } catch (error) {
        await txConnection.rollbackToSavepoint(savepointName);
        throw error;
      }
    }

    // Start a new top-level transaction
    const client = await getCurrentPool().connect();
    const txConnection = new Transaction(client, {
      onLogStatement: postgresOptions.onLogStatement,
    });
    try {
      await txConnection.query('BEGIN');

      // Create transaction context
      const txContext: TransactionContext = {
        connection: txConnection,
        savepoints: [],
        isCommitted: false,
        isRolledBack: false,
      };

      // Run the callback within the transaction context
      const result = await transactionStorage.run(txContext, async () => {
        return await callback();
      });

      await txConnection.query('COMMIT');
      txContext.isCommitted = true;
      return result;
    } catch (error) {
      await txConnection.query('ROLLBACK');
      throw error;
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

  /**
   * Get the current transaction from the AsyncLocalStorage context.
   * Returns null if not in a transaction.
   */
  function getCurrentTransaction(): Transaction | null {
    const txContext = transactionStorage.getStore();
    return txContext ? (txContext.connection as Transaction) : null;
  }

  async function newPool<T>(
    connectionString: string,
    fn: () => Promise<T> | T,
  ): Promise<T> {
    const pool = createPool(connectionString);
    return poolStorage.run(pool, fn);
  }

  return {
    insert,
    query,
    first,
    all,
    get,
    withConnection,
    newPool,
    transaction,
    getCurrentPool,
    getCurrentTransaction,
    clear,
    async end() {
      for (const pool of pools.values()) {
        await pool.end();
      }
    },
  };
}

export function withTransaction(
  postgres: ReturnType<typeof createPostgres>,
): RequestHandler {
  return async function withTransactionMiddleware(req, res, next) {
    try {
      await postgres.transaction(async () => {
        await new Promise((resolve, reject) => {
          res.on('finish', resolve);
          res.on('error', reject);
          next();
        });
      });
    } catch (error) {
      next(error);
    }
  };
}

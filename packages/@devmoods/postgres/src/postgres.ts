import { AsyncLocalStorage } from 'node:async_hooks';

import { config } from '@devmoods/config';
import { startTimer } from '@devmoods/observability';
import * as pg from 'pg';
import {
  type Pool,
  type PoolClient,
  type PoolConfig,
  type QueryResult,
  type QueryResultRow,
} from 'pg';

import {
  ConcurrentTransactionQueryError,
  DoesNotExistError,
  mapPostgresError,
  MultipleRowsReturnedError,
  TransactionCleanupError,
  TransactionFinishedError,
} from './errors.js';
import { formatSql, type SqlStatement } from './sql.js';

export {
  CheckViolationError,
  ConcurrentTransactionQueryError,
  DeadlockDetectedError,
  DoesNotExistError,
  ForeignKeyViolationError,
  IntegrityError,
  MultipleRowsReturnedError,
  NotNullViolationError,
  PostgresError,
  SerializationFailureError,
  TransactionCleanupError,
  TransactionFinishedError,
  UniqueViolationError,
} from './errors.js';

export const escapePostgresIdentifier = pg.escapeIdentifier;
export const escapePostgresLiteral = pg.escapeLiteral;

export type Postgres = ReturnType<typeof createPostgres>;

export interface PostgresOptions extends PoolConfig, ConnectionOptions {
  onError?: (error: Error, pool: Pool) => void;
  url?: PoolConfig['connectionString'];
}

export type JsonValue =
  | null
  | string
  | number
  | boolean
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface PostgresSerializable {
  toPostgres(prepareValue: (value: QueryValue) => unknown): unknown;
}

export type QueryValue =
  | null
  | string
  | number
  | boolean
  | Date
  | Buffer
  | Uint8Array
  | JsonValue
  | QueryValue[]
  | PostgresSerializable;

export interface ConnectionOptions {
  onLogStatement?: (
    statement: SqlStatement | string,
    values: QueryValue[] | undefined,
    duration: number,
  ) => void;
  printSql?: boolean;
}

export interface TransactionContext {
  connection: Transaction;
  savepoints: string[];
  isCommitted: boolean;
  isRolledBack: boolean;
  postgresId?: symbol;
  parent?: TransactionContext;
}

export const transactionStorage = new AsyncLocalStorage<TransactionContext>();

export class Connection {
  client: PoolClient;
  options: ConnectionOptions;

  constructor(client: PoolClient, options: ConnectionOptions) {
    this.client = client;
    this.options = options;
  }

  logStatement(
    text: string | SqlStatement,
    values: QueryValue[] | undefined,
    duration: number,
  ) {
    if (this.options.onLogStatement) {
      this.options.onLogStatement(text, values, duration);
    }

    if (this.options.printSql) {
      // oxlint-disable-next-line no-console
      console.log(
        `\n${formatSql(text)}\n\nValues: ${JSON.stringify(values)}\nDuration: ${duration}ms\n`,
      );
    }
  }

  async query<T extends QueryResultRow>(
    text: string | SqlStatement,
    values?: QueryValue[],
  ): Promise<QueryResult<T>> {
    const timer = startTimer();
    try {
      // pg clones query configs, so evaluate getters on the original statement.
      const query =
        typeof text === 'string'
          ? text
          : { text: text.text, values: text.values };
      return await this.client.query(query, values);
    } catch (error: any) {
      throw mapPostgresError(error);
      /* c8 ignore next 2*/
    } finally {
      this.logStatement?.(text, values, timer.getDuration());
    }
  }

  /**
   * Returns all rows from the result set.
   */
  async all<T extends QueryResultRow>(
    text: string | SqlStatement,
    values?: QueryValue[],
  ): Promise<T[]> {
    const result = await this.query<T>(text, values);
    /* v8 ignore if -- @preserve */
    if (result.rows) {
      return result.rows;
    }
    /* v8 ignore next -- @preserve */
    return [];
  }

  /**
   * Execute an query on the current connection.
   *
   * Currently an alias for `query()` to show intent.
   */
  async insert<T extends QueryResultRow>(
    text: string | SqlStatement,
    values?: QueryValue[],
  ): Promise<QueryResult<T>> {
    return await this.query(text, values);
  }

  /**
   * Returns the first row of the result set if any.
   *
   * Return `null` if no row is found.
   */
  async first<T extends QueryResultRow>(
    text: string | SqlStatement,
    values?: QueryValue[],
  ): Promise<T | null> {
    const result = await this.query<T>(text, values);
    return result.rows && result.rows.length ? result.rows[0] : null;
  }

  /**
   * Returns exaclty one row from the result set.
   *
   * Throws an error if no row is found or if multiple rows are returned.
   */
  async get<T extends QueryResultRow>(
    text: string | SqlStatement,
    values?: QueryValue[],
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

function createTransactionCleanupError(
  message: string,
  originalError: unknown,
  cleanupError: unknown,
) {
  return new TransactionCleanupError(message, {
    cause: originalError,
    originalError,
    cleanupError,
  });
}

export class Transaction extends Connection {
  savepoints: string[] = [];
  isCommitted = false;
  isRolledBack = false;
  isReleased = false;
  private activeQuery: Promise<unknown> | null = null;

  override async query<T extends QueryResultRow>(
    text: string | SqlStatement,
    values?: QueryValue[],
  ): Promise<QueryResult<T>> {
    if (this.isReleased) {
      throw new TransactionFinishedError(
        'The transaction is already finished. Await all queries before the transaction callback returns.',
      );
    }
    if (this.activeQuery) {
      throw new ConcurrentTransactionQueryError(
        'Concurrent queries are not allowed inside a transaction. Await each query before starting the next one.',
      );
    }

    const query = super.query<T>(text, values);
    this.activeQuery = query;
    try {
      return await query;
    } finally {
      this.activeQuery = null;
    }
  }

  async waitForIdle(): Promise<void> {
    try {
      await this.activeQuery;
      /* c8 ignore next 2 */
    } catch {
      // Ignore query errors while waiting for the connection to become idle.
    }
  }

  async createSavepoint(): Promise<string> {
    const savepointName = `sp_${this.savepoints.length + 1}`;
    await this.query(`SAVEPOINT ${savepointName}`);
    this.savepoints.push(savepointName);
    return savepointName;
  }

  async rollbackToSavepoint(savepointName: string): Promise<void> {
    await this.query(`ROLLBACK TO SAVEPOINT ${savepointName}`);
    const index = this.savepoints.indexOf(savepointName);
    /* v8 ignore next -- @preserve */
    if (index !== -1) {
      this.savepoints.splice(index);
    }
  }

  async releaseSavepoint(savepointName: string): Promise<void> {
    await this.query(`RELEASE SAVEPOINT ${savepointName}`);
    const index = this.savepoints.indexOf(savepointName);
    /* v8 ignore next -- @preserve */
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
  url = config.POSTGRES_URL,
  printSql = config.POSTGRES_PRINT_SQL,
  onLogStatement,
  ...postgresOptions
}: PostgresOptions = {}) {
  const postgresId = Symbol('postgres');
  const pools = new Map<string, Pool>();

  // Storage for injecting different postgres instances (useful for tests)
  const poolStorage = new AsyncLocalStorage<Pool>();

  function createPool(connectionString: string) {
    let pool = pools.get(connectionString);
    if (pool) {
      return pool;
    }
    pool = new pg.Pool({ connectionString, ...postgresOptions });
    pool.on('error', (error) => {
      onError?.(error, pool);
    });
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

  function getTransactionContext(): TransactionContext | undefined {
    let context = transactionStorage.getStore();
    while (context && context.postgresId !== postgresId) {
      context = context.parent;
    }
    return context;
  }

  async function withConnection<T>(
    callback: (connection: Connection) => Promise<T>,
  ) {
    // Check if we're already in a transaction context
    const txContext = getTransactionContext();
    if (txContext) {
      return callback(txContext.connection);
    }

    const client = await getCurrentPool().connect();
    try {
      const result = await callback(
        new Connection(client, {
          onLogStatement,
          printSql,
        }),
      );
      return result;
      /* c8 ignore next 2*/
    } finally {
      client.release();
    }
  }

  /**
   * Run queries inside a BEGIN, COMMIT / ROLLBACK transaction.
   *
   * Supports nested transactions using SAVEPOINT.
   */
  async function transaction<T>(callback: () => Promise<T> | T) {
    // Check if we're already in a transaction context
    const existingTxContext = getTransactionContext();

    if (existingTxContext) {
      // We're already in a transaction, create a savepoint for nested transaction
      const txConnection = existingTxContext.connection;
      const savepointName = await txConnection.createSavepoint();

      try {
        const result = await callback();
        await txConnection.waitForIdle();
        await txConnection.releaseSavepoint(savepointName);
        return result;
      } catch (error) {
        try {
          await txConnection.waitForIdle();
          await txConnection.rollbackToSavepoint(savepointName);
        } catch (rollbackError) {
          throw createTransactionCleanupError(
            'Nested transaction failed and rollback to savepoint also failed.',
            error,
            rollbackError,
          );
        }
        throw error;
      }
    }

    // Start a new top-level transaction
    const client = await getCurrentPool().connect();
    const txConnection = new Transaction(client, {
      onLogStatement,
      printSql,
    });
    const txContext: TransactionContext = {
      connection: txConnection,
      savepoints: txConnection.savepoints,
      isCommitted: txConnection.isCommitted,
      isRolledBack: txConnection.isRolledBack,
      postgresId,
      parent: transactionStorage.getStore(),
    };
    try {
      await txConnection.query('BEGIN');

      // Run the callback within the transaction context
      const result = await transactionStorage.run(txContext, async () => {
        return await callback();
      });

      await txConnection.waitForIdle();
      await txConnection.query('COMMIT');
      txConnection.isCommitted = true;
      txContext.isCommitted = true;
      return result;
    } catch (error) {
      try {
        await txConnection.waitForIdle();
        await txConnection.query('ROLLBACK');
        txConnection.isRolledBack = true;
        txContext.isRolledBack = true;
      } catch (rollbackError) {
        throw createTransactionCleanupError(
          'Transaction failed and rollback also failed.',
          error,
          rollbackError,
        );
      }
      throw error;
      /* c8 ignore next 2*/
    } finally {
      txConnection.isReleased = true;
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
    const txContext = getTransactionContext();
    return txContext ? txContext.connection : null;
  }

  async function newPool<T>(
    connectionString: string,
    fn: () => Promise<T> | T,
  ): Promise<T> {
    const pool = new pg.Pool({ connectionString, ...postgresOptions });
    pool.on('error', (error) => {
      onError?.(error, pool);
    });

    try {
      return await poolStorage.run(pool, fn);
    } finally {
      await pool.end();
    }
  }

  /**
   * Convert a string to a consistent numeric lock ID using a simple hash function.
   * This ensures the same string always produces the same lock ID.
   */
  function stringToLockId(str: string): number {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      const char = str.charCodeAt(i);
      hash = (hash << 5) - hash + char;
      hash = hash & hash; // Convert to 32-bit integer
    }
    // Ensure positive integer and avoid 0
    /* v8 ignore next -- @preserve */
    return Math.abs(hash) || 1;
  }

  /**
   * Run a callback within a PostgreSQL session-level advisory lock.
   * The lock is acquired on a dedicated connection and released when the callback
   * completes, throws, or the lock connection is closed.
   *
   * This helper is not transaction-scoped. If called inside `postgres.transaction()`,
   * the advisory lock is still acquired on a separate session and is released when
   * the callback finishes, not when the surrounding transaction commits or rolls back.
   *
   * @param lockId - A unique identifier for the advisory lock (string or positive integer)
   * @param callback - The function to execute while holding the lock
   * @returns The result of the callback
   */
  async function advisoryLock<T>(
    lockId: string | number,
    callback: () => Promise<T> | T,
  ): Promise<T>;

  /**
   * Run a callback within a PostgreSQL session-level advisory lock.
   * The lock is acquired on a dedicated connection and released when the callback
   * completes, throws, or the lock connection is closed.
   *
   * This helper is not transaction-scoped. If called inside `postgres.transaction()`,
   * the advisory lock is still acquired on a separate session and is released when
   * the callback finishes, not when the surrounding transaction commits or rolls back.
   *
   * @param lockId - A unique identifier for the advisory lock (string or positive integer)
   * @param options - Optional configuration including timeout and retry interval
   * @param callback - The function to execute while holding the lock
   * @returns The result of the callback
   */
  async function advisoryLock<T>(
    lockId: string | number,
    options: { timeout?: number; retryInterval?: number },
    callback: () => Promise<T> | T,
  ): Promise<T>;
  async function advisoryLock<T>(
    lockId: string | number,
    optionsOrCallback:
      | { timeout?: number; retryInterval?: number }
      | (() => Promise<T> | T),
    callback?: () => Promise<T> | T,
  ): Promise<T> {
    let numericLockId: number;

    if (typeof lockId === 'string') {
      if (!lockId.trim()) {
        throw new Error('Advisory lock ID cannot be an empty string');
      }
      numericLockId = stringToLockId(lockId);
    } else {
      if (!Number.isInteger(lockId) || lockId <= 0) {
        throw new Error(
          'Advisory lock ID must be a positive integer or non-empty string',
        );
      }
      numericLockId = lockId;
    }

    // Handle overloaded parameters
    let actualCallback: () => Promise<T> | T;
    let timeout: number | undefined;
    let retryInterval: number = 10;

    if (typeof optionsOrCallback === 'function') {
      // advisoryLock(lockId, callback)
      actualCallback = optionsOrCallback;
    } else {
      // advisoryLock(lockId, options, callback)
      timeout = optionsOrCallback.timeout;
      retryInterval = optionsOrCallback.retryInterval ?? 10;
      actualCallback = callback!;
    }

    // Use a dedicated connection for advisory locks to ensure they work across the pool
    const client = await getCurrentPool().connect();
    let destroyClient = false;
    try {
      if (timeout && timeout > 0) {
        // Use polling with pg_try_advisory_lock for timeout scenarios
        const startTime = Date.now();
        let lockAcquired = false;

        while (Date.now() - startTime < timeout) {
          const result = await client.query('SELECT pg_try_advisory_lock($1)', [
            numericLockId,
          ]);

          if (result.rows[0].pg_try_advisory_lock) {
            lockAcquired = true;
            break;
          }

          // Wait before trying again
          await new Promise((resolve) => setTimeout(resolve, retryInterval));
        }

        // Final attempt to acquire the lock
        /* v8 ignore next -- @preserve */
        if (!lockAcquired) {
          const finalResult = await client.query(
            'SELECT pg_try_advisory_lock($1)',
            [numericLockId],
          );

          if (!finalResult.rows[0].pg_try_advisory_lock) {
            throw new Error(
              `Advisory lock timeout: failed to acquire lock ${numericLockId} within ${timeout}ms`,
            );
          }
        }
      } else {
        // Use blocking lock for no-timeout scenarios
        await client.query('SELECT pg_advisory_lock($1)', [numericLockId]);
      }

      try {
        // Execute the callback while holding the lock
        return await actualCallback();
      } finally {
        // Always release the lock, even if the callback throws an error
        try {
          await client.query('SELECT pg_advisory_unlock($1)', [numericLockId]);
        } catch {
          // Destroy the session so PostgreSQL releases any lock it may still hold.
          destroyClient = true;
        }
      }
    } finally {
      client.release(destroyClient);
    }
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
    advisoryLock,
    getCurrentPool,
    getCurrentTransaction,
    connectionString: url,
    async end() {
      for (const pool of pools.values()) {
        await pool.end();
      }
      pools.clear();
    },
  };
}

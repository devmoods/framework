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

import { formatSql, sql, type SqlStatement } from './sql.js';

export const escapePostgresIdentifier = pg.escapeIdentifier;
export const escapePostgresLiteral = pg.escapeLiteral;

export type Postgres = ReturnType<typeof createPostgres>;

export interface PostgresOptions extends PoolConfig, ConnectionOptions {
  onError?: (error: Error, pool: Pool) => void;
  url?: PoolConfig['connectionString'];
}

export class DoesNotExistError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'DoesNotExistError';
  }
}

export class MultipleRowsReturnedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'MultipleRowsReturnedError';
  }
}

export class PostgresError extends Error {
  code?: string;
  detail?: string;

  constructor(
    message: string,
    options?: ErrorOptions & { code?: string; detail?: string },
  ) {
    super(message, options);
    this.name = 'PostgresError';
    this.code = options?.code;
    this.detail = options?.detail;
  }
}

export class IntegrityError extends PostgresError {
  constructor(
    message: string,
    options?: ErrorOptions & { code?: string; detail?: string },
  ) {
    super(message, options);
    this.name = 'IntegrityError';
  }
}

export class UniqueViolationError extends IntegrityError {
  constructor(
    message: string,
    options?: ErrorOptions & { code?: string; detail?: string },
  ) {
    super(message, options);
    this.name = 'UniqueViolationError';
  }
}

export class ForeignKeyViolationError extends IntegrityError {
  constructor(
    message: string,
    options?: ErrorOptions & { code?: string; detail?: string },
  ) {
    super(message, options);
    this.name = 'ForeignKeyViolationError';
  }
}

export class NotNullViolationError extends IntegrityError {
  constructor(
    message: string,
    options?: ErrorOptions & { code?: string; detail?: string },
  ) {
    super(message, options);
    this.name = 'NotNullViolationError';
  }
}

export class CheckViolationError extends IntegrityError {
  constructor(
    message: string,
    options?: ErrorOptions & { code?: string; detail?: string },
  ) {
    super(message, options);
    this.name = 'CheckViolationError';
  }
}

export class SerializationFailureError extends PostgresError {
  constructor(
    message: string,
    options?: ErrorOptions & { code?: string; detail?: string },
  ) {
    super(message, options);
    this.name = 'SerializationFailureError';
  }
}

export class DeadlockDetectedError extends PostgresError {
  constructor(
    message: string,
    options?: ErrorOptions & { code?: string; detail?: string },
  ) {
    super(message, options);
    this.name = 'DeadlockDetectedError';
  }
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
  connection: Connection;
  savepoints: string[];
  isCommitted: boolean;
  isRolledBack: boolean;
}

export const transactionStorage = new AsyncLocalStorage<TransactionContext>();

interface PostgresDriverError extends Error {
  code: string;
  detail?: string;
}

function isPostgresDriverError(error: unknown): error is PostgresDriverError {
  return error instanceof Error && typeof (error as { code?: unknown }).code === 'string';
}

function mapPostgresError(error: unknown): unknown {
  if (!isPostgresDriverError(error)) {
    return error;
  }

  const message = error.detail ? `${error.message}: ${error.detail}` : error.message;
  const options = {
    cause: error,
    code: error.code,
    detail: error.detail,
  };

  switch (error.code) {
    case '23505':
      return new UniqueViolationError(message, options);
    case '23503':
      return new ForeignKeyViolationError(message, options);
    case '23502':
      return new NotNullViolationError(message, options);
    case '23514':
      return new CheckViolationError(message, options);
    case '40001':
      return new SerializationFailureError(message, options);
    case '40P01':
      return new DeadlockDetectedError(message, options);
    default:
      return new PostgresError(message, options);
  }
}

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
      return await this.client.query(text, values);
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
      onLogStatement,
      printSql,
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
      /* c8 ignore next 2*/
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
    const result = await poolStorage.run(pool, fn);
    await pool.end();
    pools.delete(connectionString);
    return result;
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
   * Run a callback within an advisory lock.
   * The lock is automatically released when the callback completes or throws an error.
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
   * Run a callback within an advisory lock.
   * The lock is automatically released when the callback completes or throws an error.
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
    try {
      if (timeout && timeout > 0) {
        // Use polling with pg_try_advisory_lock for timeout scenarios
        const startTime = Date.now();
        let lockAcquired = false;

        while (Date.now() - startTime < timeout) {
          const result = await client.query(
            sql`SELECT pg_try_advisory_lock(${numericLockId})`,
          );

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
            sql`SELECT pg_try_advisory_lock(${numericLockId})`,
          );

          if (!finalResult.rows[0].pg_try_advisory_lock) {
            throw new Error(
              `Advisory lock timeout: failed to acquire lock ${numericLockId} within ${timeout}ms`,
            );
          }
        }
      } else {
        // Use blocking lock for no-timeout scenarios
        await client.query(sql`SELECT pg_advisory_lock(${numericLockId})`);
      }

      try {
        // Execute the callback while holding the lock
        return await actualCallback();
      } finally {
        // Always release the lock, even if the callback throws an error
        try {
          await client.query(sql`SELECT pg_advisory_unlock(${numericLockId})`);
          /* c8 ignore next 5 */
        } catch {
          // Log the unlock error but don't throw it, as the lock will be released
          // when the connection is closed anyway
        }
      }
    } finally {
      client.release();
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

import { AsyncLocalStorage } from 'node:async_hooks';
import * as diagnosticsChannel from 'node:diagnostics_channel';
import { inspect } from 'node:util';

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
  CommitHookError,
  ConcurrentTransactionQueryError,
  DoesNotExistError,
  mapPostgresError,
  MultipleRowsReturnedError,
  PostgresError,
  TransactionAbortedError,
  TransactionCleanupError,
  TransactionFinishedError,
} from './errors.js';
import { formatSql, type SqlStatement } from './sql.js';

export {
  CheckViolationError,
  CommitHookError,
  ConcurrentTransactionQueryError,
  DeadlockDetectedError,
  DoesNotExistError,
  ForeignKeyViolationError,
  IntegrityError,
  mapPostgresError,
  MultipleRowsReturnedError,
  NotNullViolationError,
  PostgresError,
  type PostgresErrorOptions,
  SerializationFailureError,
  TransactionAbortedError,
  TransactionCleanupError,
  TransactionFinishedError,
  UniqueViolationError,
} from './errors.js';

/**
 * Each step of a `postgres.transaction()`, for tests that check runs of the
 * code against the model in `specs/postgres-transactions`. The events are
 * only published while the channel has a subscriber.
 *
 * @internal The events follow the model, and can change in any version.
 */
export const transactionTraceChannel = diagnosticsChannel.channel(
  'devmoods:postgres:transaction',
);

/** A query of `postgres.transaction()`. USER is a query from user code. */
export type TransactionTraceQueryKind =
  | 'BEGIN'
  | 'USER'
  | 'SAVEPOINT'
  | 'RELEASE'
  | 'ROLLBACK_TO'
  | 'COMMIT'
  | 'ROLLBACK';

/**
 * How a query ended: `rollback` is a COMMIT that rolled back, `aborted` a
 * 25P02 error, `error` another Postgres error, `transport` any other error,
 * and `notSent` a query that was not sent, as the connection is broken.
 */
export type TransactionTraceResult =
  | 'ok'
  | 'rollback'
  | 'aborted'
  | 'error'
  | 'transport'
  | 'notSent';

/**
 * One step of the model. A frame is the top-level transaction (0) or a
 * nested one (1 and up, in the order they start).
 */
export type TransactionTraceStep =
  | { step: 'begin' }
  | {
      step: 'queryDone';
      kind: TransactionTraceQueryKind;
      result: TransactionTraceResult;
    }
  | {
      step:
        | 'userQuery'
        | 'onCommit'
        | 'callbackReturns'
        | 'callbackThrows'
        | 'continues';
      frame: number;
    }
  | { step: 'nested'; frame: number; child: number }
  | { step: 'clientError' }
  | { step: 'end' }
  /** User code did something that is not in the model, like a manual savepoint. */
  | { step: 'outOfModel'; reason: string };

/** The state of the transaction just before the step. */
export interface TransactionTraceState {
  /** Queries that are queued or run. */
  queue: number;
  savepoints: string[];
  /** The number of hooks in each list of `commitHooks`. */
  commitHooks: number[];
  /** The open query scopes. */
  scopes: number;
  isBroken: boolean;
  abortError: boolean;
  isFinishing: boolean;
  isReleased: boolean;
  isCommitted: boolean;
  isRolledBack: boolean;
}

export type TransactionTraceEvent = TransactionTraceStep & {
  transaction: Transaction;
  state: TransactionTraceState;
};

export const escapePostgresIdentifier = pg.escapeIdentifier;
export const escapePostgresLiteral = pg.escapeLiteral;

export type Postgres = ReturnType<typeof createPostgres>;

/**
 * How long a connection in the pool can be idle before it is closed. With the
 * 10 seconds of pg-pool, a visit to a quiet app often waits for new ones. Less
 * than 4 minutes, as some cloud networks then drop idle connections.
 */
const IDLE_TIMEOUT_MS = 3 * 60_000;

export interface PostgresOptions extends PoolConfig, ConnectionOptions {
  /**
   * Called when a connection fails outside of a query, both for idle
   * connections and for connections that are in use.
   */
  onError?: (error: Error, pool: Pool) => void;
  /**
   * The database to connect to. `connectionString` is an alias for this.
   */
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
  /**
   * Called after every query. `duration` is in seconds.
   */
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
  /** The pool from `newPool()` that the transaction runs in, if any. */
  pool?: Pool;
  parent?: TransactionContext;
}

export const transactionStorage = new AsyncLocalStorage<TransactionContext>();

export class Connection {
  client: PoolClient;
  options: ConnectionOptions;
  /**
   * True when a query failed with a non-Postgres error (e.g. client-side query
   * timeout or socket loss), which can leave a query running on the server or
   * the connection state out of sync.
   */
  isBroken = false;
  brokenError: unknown = null;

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
        `\n${formatSql(text)}\n\nValues: ${inspect(values ?? (typeof text === 'string' ? undefined : text.values))}\nDuration: ${(duration * 1000).toFixed(2)}ms\n`,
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
      const mappedError = mapPostgresError(error);
      if (!(mappedError instanceof PostgresError)) {
        this.brokenError ??= mappedError;
        this.isBroken = true;
      }
      throw mappedError;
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
    const rowCount = result.rows.length;
    if (rowCount === 0) {
      throw new DoesNotExistError('Row matching query not found');
    }

    if (rowCount > 1) {
      throw new MultipleRowsReturnedError(
        `Call to postgres.get() returned ${rowCount} rows. Expected 1.`,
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

/**
 * A savepoint, or the transaction, is rolled back when a nested transaction
 * in it still runs. RELEASE or COMMIT would save what that one did so far,
 * also when it fails later.
 */
const NESTED_RUNNING_MESSAGE =
  'A nested postgres.transaction() still ran when the callback around it returned, so it was rolled back. Await every nested postgres.transaction().';

function formatSavepointName(savepointName: string): string {
  return /^[a-z_][a-z0-9_]*$/.test(savepointName)
    ? savepointName
    : escapePostgresIdentifier(savepointName);
}

export type CommitHook = () => unknown;

/**
 * Where a query in a transaction comes from: the transaction itself, or a
 * nested transaction.
 *
 * @internal
 */
export interface QueryScope {
  isClosed: boolean;
  /** The transaction it belongs to, for the trace: 0 for the top-level one. */
  frame: number;
}

export class Transaction extends Connection {
  savepoints: string[] = [];
  /**
   * The hooks from `onCommit()`. The first list belongs to the transaction,
   * and each savepoint has the next one.
   */
  private commitHooks: CommitHook[][] = [[]];
  isCommitted = false;
  isRolledBack = false;
  isReleased = false;
  /**
   * The query error that made Postgres abort the transaction. It ignores all
   * queries after it, until a rollback to a savepoint.
   */
  abortError: unknown = null;
  /** Settles when the last queued query is done. It never rejects. */
  private queue: Promise<unknown> = Promise.resolve();
  private pendingQueries = 0;
  private scopeStorage = new AsyncLocalStorage<QueryScope>();
  private rootScope: QueryScope = { isClosed: false, frame: 0 };
  /** The open scopes, the innermost last. Only it can run queries. */
  private scopes: QueryScope[] = [this.rootScope];
  private isFinishing = false;
  private allowFinalQuery = false;
  /** Set by `queryAs()` for the next call of `query()`. */
  private nextQuery: {
    kind: TransactionTraceQueryKind;
    onDone?: () => void;
  } | null = null;
  private frameCount = 1;

  /**
   * Publish a step on `transactionTraceChannel`, with the state before it.
   *
   * @internal
   */
  trace(
    step: TransactionTraceStep,
    state: Partial<TransactionTraceState> = {},
  ): void {
    if (!transactionTraceChannel.hasSubscribers) {
      return;
    }
    const event: TransactionTraceEvent = {
      ...step,
      transaction: this,
      state: {
        queue: this.pendingQueries,
        savepoints: [...this.savepoints],
        commitHooks: this.commitHooks.map((hooks) => hooks.length),
        scopes: this.scopes.length,
        isBroken: this.isBroken,
        abortError: this.abortError !== null,
        isFinishing: this.isFinishing,
        isReleased: this.isReleased,
        isCommitted: this.isCommitted,
        isRolledBack: this.isRolledBack,
        ...state,
      },
    };
    transactionTraceChannel.publish(event);
  }

  /** The frame of the code that runs now, for the trace. */
  private get currentFrame(): number {
    return (this.scopeStorage.getStore() ?? this.rootScope).frame;
  }

  /**
   * Queries that start while another one runs wait for it, so they run one
   * by one on the connection, like when each is awaited.
   */
  override async query<T extends QueryResultRow>(
    text: string | SqlStatement,
    values?: QueryValue[],
  ): Promise<QueryResult<T>> {
    const { kind, onDone } = this.nextQuery ?? { kind: 'USER' };
    this.nextQuery = null;
    const isFinalQuery = this.allowFinalQuery;
    this.allowFinalQuery = false;
    if (!isFinalQuery) {
      this.assertCanQuery();
    }
    // currentFrame reads the AsyncLocalStorage, so only when it is traced
    if (kind === 'USER' && transactionTraceChannel.hasSubscribers) {
      this.trace({ step: 'userQuery', frame: this.currentFrame });
    }

    // runQuery() takes it off when the query is done, in the same tick
    this.pendingQueries++;
    const result = this.queue.then(() =>
      this.runQuery<T>(text, values, kind, onDone),
    );
    this.queue = result.catch(() => {});
    return await result;
  }

  /**
   * A query that `postgres.transaction()` runs itself. `onDone` runs when it
   * works, before any other code can run.
   *
   * @internal
   */
  async queryAs(
    kind: Exclude<TransactionTraceQueryKind, 'USER'>,
    text: string,
    onDone?: () => void,
  ): Promise<QueryResult<any>> {
    const next = { kind, onDone };
    this.nextQuery = next;
    const result = this.query(text);
    // query() has taken it, unless it is mocked in a test
    const isTaken = this.nextQuery !== next;
    this.nextQuery = null;
    if (isTaken) {
      return await result;
    }
    // A mock did not pass the call on at once: do the bookkeeping after it
    const value = await result;
    onDone?.();
    return value;
  }

  private async runQuery<T extends QueryResultRow>(
    text: string | SqlStatement,
    values: QueryValue[] | undefined,
    kind: TransactionTraceQueryKind,
    onDone: (() => void) | undefined,
  ): Promise<QueryResult<T>> {
    if (this.isBroken) {
      this.trace({ step: 'queryDone', kind, result: 'notSent' });
      this.pendingQueries--;
      // The failed statement may still run on the server, so a query sent
      // now would wait behind it, and the transaction is rolled back anyway.
      throw new TransactionAbortedError(
        'The transaction will be rolled back, because its connection failed during an earlier query.',
        { cause: this.brokenError },
      );
    }
    // A failed query changes these before the trace can see it
    const hadAbortError = this.abortError !== null;
    try {
      const result = await super.query<T>(text, values);
      this.trace({
        step: 'queryDone',
        kind,
        result:
          kind === 'COMMIT' && result.command === 'ROLLBACK'
            ? 'rollback'
            : 'ok',
      });
      this.pendingQueries--;
      onDone?.();
      return result;
    } catch (error) {
      this.trace(
        {
          step: 'queryDone',
          kind,
          result: !(error instanceof PostgresError)
            ? 'transport'
            : error.code === '25P02'
              ? 'aborted'
              : 'error',
        },
        { isBroken: false, abortError: hadAbortError },
      );
      this.pendingQueries--;
      // Only a Postgres server error aborts the transaction; 25P02 is the
      // error for a query that was ignored after the abort.
      if (
        this.abortError === null &&
        error instanceof PostgresError &&
        error.code !== '25P02'
      ) {
        this.abortError = error;
      }
      throw error;
    }
  }

  /**
   * Check that a query, or `onCommit()`, can start in the current scope.
   */
  private assertCanQuery(call: 'query' | 'onCommit' = 'query'): void {
    const isQuery = call === 'query';
    if (this.isReleased || this.isFinishing) {
      throw new TransactionFinishedError(
        isQuery
          ? 'The transaction is already finished. Await all queries before the transaction callback returns.'
          : 'The transaction is already finished. Call onCommit() before the transaction callback returns.',
      );
    }
    const scope = this.scopeStorage.getStore() ?? this.rootScope;
    if (scope.isClosed) {
      throw new TransactionFinishedError(
        isQuery
          ? 'The nested transaction is already finished. Await all queries before its callback returns.'
          : 'The nested transaction is already finished. Call onCommit() before its callback returns.',
      );
    }
    if (scope !== this.scopes.at(-1)) {
      throw new ConcurrentTransactionQueryError(
        isQuery
          ? 'A query started outside of a nested transaction while it runs. Await the nested postgres.transaction() before you start other queries in the same transaction.'
          : 'onCommit() was called outside of a nested transaction while it runs. Await the nested postgres.transaction() first.',
      );
    }
  }

  /**
   * Start the scope of a nested transaction. Until it is closed, only
   * queries started inside `runInScope()` can run, so no query from outside
   * ends up in the savepoint.
   *
   * @internal Used by `postgres.transaction()`. A scope that is not closed
   * blocks every other query in the transaction.
   */
  openScope(): QueryScope {
    this.assertCanQuery();
    if (this.pendingQueries > 0) {
      throw new ConcurrentTransactionQueryError(
        'A nested postgres.transaction() can not start while other queries in the same transaction run. Await them first.',
      );
    }
    const scope: QueryScope = { isClosed: false, frame: this.frameCount++ };
    if (transactionTraceChannel.hasSubscribers) {
      this.trace({
        step: 'nested',
        frame: this.currentFrame,
        child: scope.frame,
      });
    }
    this.scopes.push(scope);
    return scope;
  }

  /** @internal */
  runInScope<R>(scope: QueryScope, callback: () => R): R {
    return this.scopeStorage.run(scope, callback);
  }

  /**
   * Close the scope, and the scopes of nested transactions not awaited in it.
   *
   * @internal
   */
  closeScope(scope: QueryScope): void {
    const index = this.scopes.indexOf(scope);
    if (index > 0) {
      for (const closed of this.scopes.splice(index)) {
        closed.isClosed = true;
      }
    }
  }

  /**
   * True when a nested transaction started in the scope still runs. Without
   * a scope, in the transaction itself.
   *
   * @internal
   */
  hasNestedScope(scope: QueryScope = this.rootScope): boolean {
    const index = this.scopes.indexOf(scope);
    return index !== -1 && index < this.scopes.length - 1;
  }

  /**
   * Close the scope when the callback of its nested transaction is done, and
   * put a new one in its place for the queries that end the savepoint. Until
   * those are done, queries from outside must still be refused. Returns the
   * closed scope when it was already closed.
   *
   * @internal
   */
  replaceScope(scope: QueryScope): QueryScope {
    if (scope.isClosed) {
      return scope;
    }
    this.closeScope(scope);
    const cleanupScope: QueryScope = { isClosed: false, frame: scope.frame };
    this.scopes.push(cleanupScope);
    return cleanupScope;
  }

  async waitForIdle(): Promise<void> {
    while (this.pendingQueries > 0) {
      await this.queue;
    }
  }

  /**
   * Run COMMIT or ROLLBACK once the callback has exited, blocking any stray
   * user queries from racing with transaction finalization.
   */
  async runFinalQuery(text: 'COMMIT' | 'ROLLBACK'): Promise<QueryResult<any>> {
    this.isFinishing = true;
    await this.waitForIdle();
    this.trace({ step: 'continues', frame: 0 });
    this.allowFinalQuery = true;
    try {
      return await this.queryAs(text, text);
    } finally {
      this.allowFinalQuery = false;
    }
  }

  /**
   * Run `hook` after the transaction commits. It is dropped if the
   * transaction, or the savepoint it was added in, is rolled back.
   */
  onCommit(hook: CommitHook): void {
    // Like a query: outside of a nested transaction that runs, the hook
    // would end up in its savepoint, and be dropped with it.
    this.assertCanQuery('onCommit');
    if (transactionTraceChannel.hasSubscribers) {
      this.trace({ step: 'onCommit', frame: this.currentFrame });
    }
    this.commitHooks.at(-1)!.push(hook);
  }

  /** Take the hooks to run after COMMIT. */
  takeCommitHooks(): CommitHook[] {
    const hooks = this.commitHooks.flat();
    this.commitHooks = [[]];
    return hooks;
  }

  async createSavepoint(): Promise<string> {
    this.trace({ step: 'outOfModel', reason: 'createSavepoint()' });
    return await this.runSavepoint();
  }

  /**
   * Undo everything done after the savepoint. The savepoint itself is kept,
   * like in Postgres, so release it when it is not needed anymore.
   */
  async rollbackToSavepoint(savepointName: string): Promise<void> {
    this.trace({ step: 'outOfModel', reason: 'rollbackToSavepoint()' });
    await this.runRollbackToSavepoint(savepointName);
  }

  async releaseSavepoint(savepointName: string): Promise<void> {
    this.trace({ step: 'outOfModel', reason: 'releaseSavepoint()' });
    await this.runReleaseSavepoint(savepointName);
  }

  /**
   * `createSavepoint()`, for `postgres.transaction()`.
   *
   * @internal
   */
  async runSavepoint(): Promise<string> {
    const savepointName = `sp_${this.savepoints.length + 1}`;
    // The bookkeeping runs in the same tick as the result. Other code that
    // waits for the query, like `waitForIdle()`, can run before this
    // function goes on, and must see the savepoint.
    await this.queryAs('SAVEPOINT', `SAVEPOINT ${savepointName}`, () => {
      this.savepoints.push(savepointName);
      this.commitHooks.push([]);
    });
    return savepointName;
  }

  /**
   * `rollbackToSavepoint()`, for `postgres.transaction()`.
   *
   * @internal
   */
  async runRollbackToSavepoint(savepointName: string): Promise<void> {
    await this.queryAs(
      'ROLLBACK_TO',
      `ROLLBACK TO SAVEPOINT ${formatSavepointName(savepointName)}`,
      () => {
        this.abortError = null;
        const index = this.savepoints.indexOf(savepointName);
        /* v8 ignore next -- @preserve */
        if (index !== -1) {
          // Postgres destroys the savepoints created after this one.
          this.savepoints.splice(index + 1);
          // The savepoint's hooks are at index + 1, as the transaction has 0.
          this.commitHooks.splice(index + 1, Infinity, []);
        }
      },
    );
  }

  /**
   * `releaseSavepoint()`, for `postgres.transaction()`.
   *
   * @internal
   */
  async runReleaseSavepoint(savepointName: string): Promise<void> {
    await this.queryAs(
      'RELEASE',
      `RELEASE SAVEPOINT ${formatSavepointName(savepointName)}`,
      () => {
        const index = this.savepoints.indexOf(savepointName);
        /* v8 ignore next -- @preserve */
        if (index !== -1) {
          // Postgres also destroys the savepoints created after this one.
          this.savepoints.splice(index);
          // Their hooks now commit with the savepoint or transaction around
          // them.
          const hooks = this.commitHooks.splice(index + 1).flat();
          this.commitHooks[index].push(...hooks);
        }
      },
    );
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
  // Without this, a `connectionString` in the pool options would win over the
  // connection string given to `newPool()`.
  connectionString: connectionStringOption,
  url = connectionStringOption ?? config.POSTGRES_URL,
  printSql = config.POSTGRES_PRINT_SQL,
  onLogStatement,
  ...postgresOptions
}: PostgresOptions = {}) {
  const postgresId = Symbol('postgres');
  const pools = new Map<string, Pool>();
  const lockPools = new Map<Pool, Pool>();
  const endingPools = new Set<Promise<void>>();

  // Storage for injecting different postgres instances (useful for tests)
  const poolStorage = new AsyncLocalStorage<Pool>();

  function buildPool(
    connectionString: string | undefined,
    overrides: PoolConfig = {},
  ) {
    const pool = new pg.Pool({
      idleTimeoutMillis: IDLE_TIMEOUT_MS,
      // Else a script that does not call end() waits for the idle timeout.
      allowExitOnIdle: true,
      ...postgresOptions,
      connectionString,
      ...overrides,
    });
    pool.on('error', (error) => {
      onError?.(error, pool);
    });
    return pool;
  }

  function createPool(connectionString: string) {
    let pool = pools.get(connectionString);
    if (pool) {
      return pool;
    }
    pool = buildPool(connectionString);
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

  /**
   * Advisory locks get their own pool. A lock keeps its connection while it
   * waits and for the whole callback. In the main pool, the waiters could take
   * every connection, so the callback holding the lock never gets one for its
   * queries, and nothing would ever finish.
   */
  function getLockPool(): Pool {
    const pool = getCurrentPool();
    let lockPool = lockPools.get(pool);
    if (!lockPool) {
      lockPool = buildPool(pool.options.connectionString, {
        min: 0,
        // Locks are rare, so by default these close after the 10 seconds of
        // pg-pool.
        idleTimeoutMillis: postgresOptions.idleTimeoutMillis,
      });
      lockPools.set(pool, lockPool);
    }
    return lockPool;
  }

  async function endPool(pool: Pool) {
    const lockPool = lockPools.get(pool);
    lockPools.delete(pool);
    const closing = Promise.allSettled([lockPool?.end(), pool.end()]).then(
      (results) => {
        const failed = results.find(
          (result): result is PromiseRejectedResult =>
            result.status === 'rejected',
        );
        if (failed) {
          throw failed.reason;
        }
      },
    );
    endingPools.add(closing);
    try {
      await closing;
    } finally {
      endingPools.delete(closing);
    }
  }

  /**
   * Check out a client from the pool.
   *
   * pg-pool only listens for errors on idle clients. Without a listener, a
   * connection that is lost while it is checked out (server restart, failover,
   * `idle_in_transaction_session_timeout`) is an unhandled 'error' event,
   * which crashes the process. The next query on the client fails instead.
   */
  async function checkout(pool: Pool) {
    const client = await pool.connect();
    let hadError = false;
    let released = false;
    const onClientError = (error: Error) => {
      hadError = true;
      onError?.(error, pool);
    };
    client.on('error', onClientError);

    return {
      client,
      release(destroy = false) {
        /* v8 ignore if -- @preserve */
        if (released) {
          return;
        }
        released = true;
        client.off('error', onClientError);
        const txStatus =
          typeof client.getTransactionStatus === 'function'
            ? client.getTransactionStatus()
            : null;
        const inTransaction = txStatus === 'T' || txStatus === 'E';
        client.release(destroy || hadError || inTransaction);
      },
    };
  }

  function getTransactionContext(): TransactionContext | undefined {
    // A transaction belongs to one pool, so `newPool()` inside a transaction
    // must not run its queries in that transaction.
    const pool = poolStorage.getStore();
    let context = transactionStorage.getStore();

    while (
      context &&
      (context.postgresId !== postgresId || context.pool !== pool)
    ) {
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

    const { client, release } = await checkout(getCurrentPool());
    const connection = new Connection(client, {
      onLogStatement,
      printSql,
    });
    try {
      const result = await callback(connection);
      return result;
      /* c8 ignore next 2*/
    } finally {
      release(connection.isBroken);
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
      // The scope opens before SAVEPOINT, so a query started at the same time
      // outside of it can not run inside the savepoint.
      const scope = txConnection.openScope();
      let savepointName: string;
      try {
        savepointName = await txConnection.runInScope(scope, () =>
          txConnection.runSavepoint(),
        );
      } catch (error) {
        txConnection.closeScope(scope);
        throw error;
      }
      let isReleasing = false;
      // Runs the queries that end the savepoint
      let cleanupScope = scope;

      try {
        let result: T;
        let isNestedRunning = false;
        let callbackThrew = true;
        try {
          result = await txConnection.runInScope(scope, callback);
          callbackThrew = false;
        } finally {
          txConnection.trace({
            step: callbackThrew ? 'callbackThrows' : 'callbackReturns',
            frame: scope.frame,
          });
          isNestedRunning = txConnection.hasNestedScope(scope);
          // Queries started from now on in the callback are strays.
          cleanupScope = txConnection.replaceScope(scope);
        }
        if (isNestedRunning) {
          throw new ConcurrentTransactionQueryError(NESTED_RUNNING_MESSAGE);
        }
        await txConnection.waitForIdle();
        txConnection.trace({ step: 'continues', frame: scope.frame });
        if (txConnection.isBroken) {
          throw new TransactionAbortedError(
            'The transaction was rolled back instead of committed, because its connection failed during a query.',
            { cause: txConnection.brokenError },
          );
        }
        isReleasing = true;
        await txConnection.runInScope(cleanupScope, () =>
          txConnection.runReleaseSavepoint(savepointName),
        );
        return result;
      } catch (error) {
        if (txConnection.isBroken) {
          throw error;
        }
        const originalError =
          isReleasing &&
          error instanceof PostgresError &&
          error.code === '25P02'
            ? new TransactionAbortedError(
                'The transaction was rolled back instead of committed, because a query in it failed. ' +
                  'Wrap a query that is allowed to fail in a nested postgres.transaction().',
                { cause: txConnection.abortError },
              )
            : error;
        try {
          await txConnection.waitForIdle();
          txConnection.trace({ step: 'continues', frame: scope.frame });
          await txConnection.runInScope(cleanupScope, async () => {
            await txConnection.runRollbackToSavepoint(savepointName);
            txConnection.trace({ step: 'continues', frame: scope.frame });
            // The savepoint is not used again. Without the release, every
            // failed nested transaction leaves one more open subtransaction.
            await txConnection.runReleaseSavepoint(savepointName);
          });
        } catch (rollbackError) {
          throw createTransactionCleanupError(
            'Nested transaction failed and rollback to savepoint also failed.',
            originalError,
            rollbackError,
          );
        }
        throw originalError;
      } finally {
        txConnection.closeScope(cleanupScope);
      }
    }

    // Start a new top-level transaction
    const { client, release } = await checkout(getCurrentPool());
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
      pool: poolStorage.getStore(),
      parent: transactionStorage.getStore(),
    };
    const markRolledBack = () => {
      txConnection.isRolledBack = true;
      txContext.isRolledBack = true;
    };
    // checkout() handles the 'error' event. This only adds it to the trace.
    let hadClientError = false;
    const traceClientError = () => {
      if (!hadClientError) {
        hadClientError = true;
        txConnection.trace({ step: 'clientError' });
      }
    };
    const isTraced = transactionTraceChannel.hasSubscribers;
    if (isTraced) {
      client.on('error', traceClientError);
    }
    let isBegun = false;
    let isCommitting = false;
    let isFinished = false;
    let destroyClient = false;
    let result: T;
    try {
      txConnection.trace({ step: 'begin' });
      await txConnection.queryAs('BEGIN', 'BEGIN');
      isBegun = true;

      try {
        // Run the callback within the transaction context
        result = await transactionStorage.run(txContext, async () => {
          return await callback();
        });
      } catch (error) {
        txConnection.trace({ step: 'callbackThrows', frame: 0 });
        throw error;
      }
      txConnection.trace({ step: 'callbackReturns', frame: 0 });

      if (txConnection.isBroken) {
        // A client-side failure (e.g. query_timeout) may leave the failed
        // statement still running on the server. Refuse to COMMIT so it can
        // never be committed behind our back, and destroy the connection.
        isFinished = true;
        destroyClient = true;
        markRolledBack();
        throw new TransactionAbortedError(
          'The transaction was rolled back instead of committed, because its connection failed during a query.',
          { cause: txConnection.brokenError },
        );
      }
      if (txConnection.hasNestedScope()) {
        throw new ConcurrentTransactionQueryError(NESTED_RUNNING_MESSAGE);
      }

      isCommitting = true;
      const { command } = await txConnection.runFinalQuery('COMMIT');
      if (command === 'ROLLBACK') {
        // A query failed and the callback caught the error. Postgres then
        // answers COMMIT with a rollback, without any error of its own.
        isFinished = true;
        markRolledBack();
        throw new TransactionAbortedError(
          'The transaction was rolled back instead of committed, because a query in it failed. ' +
            'Wrap a query that is allowed to fail in a nested postgres.transaction().',
          { cause: txConnection.abortError },
        );
      }
      txConnection.isCommitted = true;
      txContext.isCommitted = true;
    } catch (error) {
      if (isFinished) {
        throw error;
      }
      if (!isBegun) {
        destroyClient = true;
        throw error;
      }
      if (isCommitting) {
        // Postgres already rolls back and ends the transaction when COMMIT
        // returns a server error (e.g. deferred constraint or 40001). For any
        // other failure (socket loss, timeout), the state is unknown so
        // destroy the client instead of sending ROLLBACK.
        if (error instanceof PostgresError) {
          markRolledBack();
        } else {
          destroyClient = true;
        }
        throw error;
      }
      if (txConnection.isBroken) {
        // The connection failed or timed out, so sending ROLLBACK could queue
        // behind a still-running statement. Destroying the client in finally
        // closes the session and rolls the transaction back on the server.
        destroyClient = true;
        markRolledBack();
        throw error;
      }
      try {
        await txConnection.runFinalQuery('ROLLBACK');
        markRolledBack();
      } catch (rollbackError) {
        // The transaction may still be open, and the next user of the
        // connection would then run inside of it.
        destroyClient = true;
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
      if (isTraced) {
        client.off('error', traceClientError);
      }
      release(destroyClient || txConnection.isBroken);
      txConnection.trace({ step: 'end' });
    }

    // After the release, so the hooks do not hold on to the connection.
    await runCommitHooks(txConnection.takeCommitHooks());
    return result;
  }

  /**
   * Run the hooks one by one, also after one fails. The data is saved, so
   * the errors are wrapped in a `CommitHookError`: a hook's own error (like a
   * 40001) must not look like a failed transaction.
   */
  async function runCommitHooks(hooks: CommitHook[]) {
    const errors: unknown[] = [];

    for (const hook of hooks) {
      try {
        await hook();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) {
      throw new CommitHookError(errors);
    }
  }

  /**
   * Run `hook` after the current transaction commits, or now when there is no
   * transaction. It is dropped if the transaction, or the nested transaction
   * it was called in, is rolled back.
   *
   * Use it for what must only happen when the data is saved: live updates,
   * emails, jobs, cache invalidation. The hooks run in order once the
   * connection is back in the pool. If a hook throws, the others still run,
   * and `postgres.transaction()` throws a `CommitHookError` after the commit.
   */
  async function onCommit(hook: CommitHook): Promise<void> {
    const txContext = getTransactionContext();
    if (txContext) {
      txContext.connection.onCommit(hook);
      return;
    }
    await hook();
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

  /**
   * Opens a connection of its own, outside the pools, with the same options.
   * For a session that stays open, like `LISTEN`, so it does not hold a
   * connection the queries need. `connectionString` defaults to the one of the
   * current pool. Errors go to `onError`, so a lost connection does not crash
   * the process. Call `client.end()` when done.
   */
  async function connectClient({
    connectionString,
  }: { connectionString?: string } = {}): Promise<pg.Client> {
    const pool = getCurrentPool();
    const client = new pg.Client({
      ...pool.options,
      connectionString: connectionString ?? pool.options.connectionString,
    });
    client.on('error', (error) => {
      onError?.(error, pool);
    });
    try {
      await client.connect();
    } catch (error) {
      throw mapPostgresError(error);
    }
    return client;
  }

  async function newPool<T>(
    connectionString: string,
    fn: () => Promise<T> | T,
  ): Promise<T> {
    const pool = buildPool(connectionString);

    try {
      return await poolStorage.run(pool, fn);
    } finally {
      await endPool(pool);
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
   * completes, throws, or the lock connection is closed. Lock connections come
   * from a separate pool, so they do not use up the pool that runs the queries.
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
   * completes, throws, or the lock connection is closed. Lock connections come
   * from a separate pool, so they do not use up the pool that runs the queries.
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
      if (!Number.isSafeInteger(lockId) || lockId <= 0) {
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

    if (typeof actualCallback !== 'function') {
      throw new TypeError('Advisory lock callback must be a function');
    }
    if (
      timeout !== undefined &&
      (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout < 0)
    ) {
      throw new RangeError(
        'Advisory lock timeout must be a non-negative finite number',
      );
    }
    if (
      typeof retryInterval !== 'number' ||
      !Number.isFinite(retryInterval) ||
      retryInterval <= 0
    ) {
      throw new RangeError(
        'Advisory lock retryInterval must be a positive finite number',
      );
    }

    // Use a dedicated connection for advisory locks to ensure they work across the pool
    const { client, release } = await checkout(getLockPool());
    // Destroy the session unless we know that it does not hold the lock, so
    // PostgreSQL releases a lock that may still be held.
    let destroyClient = true;
    const queryLock = async (text: string) => {
      try {
        return await client.query(text, [numericLockId]);
      } catch (error) {
        throw mapPostgresError(error);
      }
    };
    try {
      if (timeout !== undefined) {
        // Use polling with pg_try_advisory_lock for timeout scenarios (0 = try once)
        const deadline = performance.now() + timeout;

        for (;;) {
          const result = await queryLock('SELECT pg_try_advisory_lock($1)');

          if (result.rows[0].pg_try_advisory_lock) {
            break;
          }

          const remaining = deadline - performance.now();
          if (remaining <= 0) {
            destroyClient = false;
            throw new Error(
              `Advisory lock timeout: failed to acquire lock ${numericLockId} within ${timeout}ms`,
            );
          }

          // Wait before trying again, but not past the deadline
          await new Promise((resolve) =>
            setTimeout(resolve, Math.min(retryInterval, remaining)),
          );
        }
      } else {
        // Use blocking lock for no-timeout scenarios
        await queryLock('SELECT pg_advisory_lock($1)');
      }

      try {
        // Execute the callback while holding the lock
        return await actualCallback();
      } finally {
        // Always release the lock, even if the callback throws an error
        try {
          await client.query('SELECT pg_advisory_unlock($1)', [numericLockId]);
          destroyClient = false;
        } catch {
          // Keep the result of the callback. The session is destroyed instead.
        }
      }
    } finally {
      release(destroyClient);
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
    onCommit,
    advisoryLock,
    getCurrentPool,
    getCurrentTransaction,
    connectClient,
    connectionString: url,
    async end() {
      const openPools = [...pools.values()];
      pools.clear();
      const results = await Promise.allSettled([
        ...endingPools,
        ...openPools.map(endPool),
      ]);
      const failed = results.find(
        (result): result is PromiseRejectedResult =>
          result.status === 'rejected',
      );
      if (failed) {
        throw failed.reason;
      }
    },
  };
}

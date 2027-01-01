import * as pg from 'pg';

import { createTestPostgres } from './utils.js';

import {
  CheckViolationError,
  CommitHookError,
  ConcurrentTransactionQueryError,
  Connection,
  createPostgres,
  DeadlockDetectedError,
  ForeignKeyViolationError,
  IntegrityError,
  NotNullViolationError,
  PostgresError,
  SerializationFailureError,
  TransactionAbortedError,
  TransactionCleanupError,
  TransactionFinishedError,
  type TransactionTraceEvent,
  transactionTraceChannel,
  UniqueViolationError,
} from '../postgres.js';
import { sql } from '../sql.js';

test('postgres select 1', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  const result = await postgres.query<{ n: number }>('SELECT 1 AS n');

  expect(result.rows[0].n).toEqual(1);
});

test('postgres select 1::text', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  const result = await postgres.query<{ n: string }>('SELECT 1::text AS n');

  expect(result.rows[0].n).toEqual('1');
});

test('postgres.query supports booleans, json, and arrays as values', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  const result = await postgres.get<{
    enabled: boolean;
    payload: { foo: string };
    ids: number[];
  }>('SELECT $1::boolean AS enabled, $2::jsonb AS payload, $3::int[] AS ids', [
    true,
    { foo: 'bar' },
    [1, 2, 3],
  ]);

  expect(result).toEqual({
    enabled: true,
    payload: { foo: 'bar' },
    ids: [1, 2, 3],
  });
});

test('postgres.query', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await postgres.query('DROP TABLE IF EXISTS posts');
  await postgres.query(
    'CREATE TABLE posts (id serial primary key, title varchar(255))',
  );

  const result = await postgres.query(
    sql`INSERT INTO posts (title) VALUES ('Hello World 1'), ('Hello World 2') RETURNING *`,
  );

  expect(result.rowCount).toEqual(2);
  expect(result.rows).toMatchInlineSnapshot(`
    [
      {
        "id": 1,
        "title": "Hello World 1",
      },
      {
        "id": 2,
        "title": "Hello World 2",
      },
    ]
  `);
});

test('postgres.query supports SqlStatement values and overrides without mutation', async () => {
  const onLogStatement = vi.fn();
  await using handle = await createTestPostgres({ onLogStatement });
  const { postgres } = handle;
  const statement = sql`SELECT ${42}::int AS n, ${null}::text AS value`;

  const result = await postgres.query(statement);

  expect(result.rows).toEqual([{ n: 42, value: null }]);
  expect(onLogStatement).toHaveBeenCalledWith(
    statement,
    undefined,
    expect.any(Number),
  );

  const values = [7, 'updated'];
  const overridden = await postgres.query(statement, values);

  expect(overridden.rows).toEqual([{ n: 7, value: 'updated' }]);
  expect(statement.values).toEqual([42, null]);
  expect(onLogStatement).toHaveBeenCalledWith(
    statement,
    values,
    expect.any(Number),
  );
});

test('postgres.newPool', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  expect(postgres.getCurrentPool().options).toEqual(
    expect.objectContaining({
      connectionString: expect.stringMatching(
        `postgresql://localhost:5432/test_`,
      ),
    }),
  );

  await postgres.newPool('postgresql://localhost:5432/postgres', async () => {
    expect(postgres.getCurrentPool().options).toEqual(
      expect.objectContaining({
        connectionString: 'postgresql://localhost:5432/postgres',
      }),
    );

    const result = await postgres.query<{ n: number }>('SELECT 1 AS n');

    expect(result.rows[0].n).toEqual(1);
  });
});

test('postgres.newPool uses an isolated pool and closes it after errors', async () => {
  const onError = vi.fn();
  await using handle = await createTestPostgres({ onError });
  const { postgres } = handle;

  const defaultPool = postgres.getCurrentPool();
  let temporaryPool: typeof defaultPool | undefined;
  const poolError = new Error('pool failed');

  await expect(
    postgres.newPool(postgres.connectionString, async () => {
      temporaryPool = postgres.getCurrentPool();

      expect(temporaryPool).not.toBe(defaultPool);

      temporaryPool.emit('error', poolError);
      throw new Error('callback failed');
    }),
  ).rejects.toThrow('callback failed');

  expect(onError).toHaveBeenCalledWith(poolError, temporaryPool);
  expect((temporaryPool as typeof defaultPool & { ended: boolean }).ended).toBe(
    true,
  );
  await expect(postgres.get('SELECT 1 AS value')).resolves.toEqual({
    value: 1,
  });
});

test('postgres.connectClient opens a connection outside the pools', async () => {
  const onError = vi.fn();
  await using handle = await createTestPostgres({ onError });
  const { postgres } = handle;
  const pool = postgres.getCurrentPool();

  const client = await postgres.connectClient();
  try {
    const { rows } = await client.query<{ database: string }>(
      'SELECT current_database() AS database',
    );

    expect(pool.options.connectionString).toContain(`/${rows[0].database}`);
    expect(pool.totalCount).toBe(0);

    const error = new Error('connection lost');
    client.emit('error', error);

    expect(onError).toHaveBeenCalledWith(error, pool);
  } finally {
    await client.end();
  }

  const other = await postgres.connectClient({
    connectionString: 'postgresql://localhost:5432/postgres',
  });
  try {
    expect(
      (await other.query('SELECT current_database() AS database')).rows[0],
    ).toEqual({ database: 'postgres' });
  } finally {
    await other.end();
  }
});

test('postgres.connectClient maps connection errors', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await expect(
    postgres.connectClient({
      connectionString: 'postgresql://localhost:5432/does_not_exist_db',
    }),
  ).rejects.toBeInstanceOf(PostgresError);
});

test('postgres onError', async () => {
  const onError = vi.fn();

  await using handle = await createTestPostgres({ onError });
  const { postgres } = handle;

  const pool = postgres.getCurrentPool();
  const error = new Error('test error');
  pool.emit('error', error);

  expect(onError).toHaveBeenCalledWith(error, pool);
});

describe('idle connections', () => {
  const readPid = (postgres: ReturnType<typeof createPostgres>) =>
    postgres.get<{ pid: number }>('SELECT pg_backend_pid() AS pid');

  const countSockets = () =>
    process
      .getActiveResourcesInfo()
      .filter((resource) => resource === 'TCPSocketWrap').length;

  /** Runs `query`, and then `ms` pass. Dropping the database needs real timers. */
  async function thenIdle<T>(ms: number, query: () => Promise<T>) {
    // pg-pool closes idle connections with setTimeout().
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    try {
      const result = await query();
      vi.advanceTimersByTime(ms);
      return result;
    } finally {
      vi.useRealTimers();
    }
  }

  test('a query after a quiet minute uses the same connection', async () => {
    await using handle = await createTestPostgres();
    const { postgres } = handle;

    const before = await thenIdle(60_000, () => readPid(postgres));

    expect(await readPid(postgres)).toEqual(before);
  });

  test('a connection is closed after three idle minutes', async () => {
    await using handle = await createTestPostgres();
    const { postgres } = handle;

    await thenIdle(3 * 60_000, () => readPid(postgres));

    expect(postgres.getCurrentPool().totalCount).toBe(0);
  });

  test('idleTimeoutMillis sets another time', async () => {
    await using handle = await createTestPostgres({ idleTimeoutMillis: 5000 });
    const { postgres } = handle;

    await thenIdle(5000, () => readPid(postgres));

    expect(postgres.getCurrentPool().totalCount).toBe(0);
  });

  test('a connection for locks is closed after ten idle seconds', async () => {
    await using handle = await createTestPostgres();
    const { postgres } = handle;

    const lockPid = await thenIdle(10_000, () =>
      postgres.advisoryLock('idle', async () => {
        const { pid } = await postgres.get<{ pid: number }>(
          `SELECT pid FROM pg_locks
          JOIN pg_database ON pg_database.oid = pg_locks.database
          WHERE locktype = 'advisory' AND datname = current_database()`,
        );

        return pid;
      }),
    );

    await vi.waitFor(async () => {
      const sessions = await postgres.all(
        sql`SELECT pid FROM pg_stat_activity WHERE pid = ${lockPid}`,
      );

      expect(sessions).toEqual([]);
    });
  });

  test('an idle connection does not keep the process running', async () => {
    await using handle = await createTestPostgres();
    const { postgres } = handle;
    const before = countSockets();

    await postgres.transaction(async () => {
      await readPid(postgres);

      expect(countSockets()).toBe(before + 1);
    });

    expect(postgres.getCurrentPool().idleCount).toBe(1);
    expect(countSockets()).toBe(before);
  });
});

test('postgres.transaction rolls back when the callback throws', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await postgres.query(
    'CREATE TABLE posts (id serial primary key, title varchar(255))',
  );

  let rolledBackTx = null as ReturnType<typeof postgres.getCurrentTransaction>;

  await expect(
    postgres.transaction(async () => {
      rolledBackTx = postgres.getCurrentTransaction();
      await postgres.insert(
        sql`INSERT INTO posts (title) VALUES ('Hello World')`,
      );
      throw new Error('should rollback');
    }),
  ).rejects.toThrow('should rollback');

  expect(rolledBackTx?.isCommitted).toEqual(false);
  expect(rolledBackTx?.isRolledBack).toEqual(true);

  const posts = await postgres.all(sql`SELECT * FROM posts`);

  expect(posts.length).toEqual(0);
});

test('postgres.get', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await postgres.query(
    'CREATE TABLE posts (id serial primary key, title varchar(255))',
  );

  const get = () => postgres.get(sql`SELECT * FROM posts WHERE title = 'ABC'`);

  await expect(get()).rejects.toThrow('Row matching query not found');

  await postgres.insert(sql`INSERT INTO posts (title) VALUES ('ABC')`);

  await expect(get()).resolves.toEqual({
    id: 1,
    title: 'ABC',
  });

  await postgres.insert(sql`INSERT INTO posts (title) VALUES ('ABC')`);

  await expect(get()).rejects.toThrow(
    'Call to postgres.get() returned 2 rows. Expected 1',
  );
});

test('sql.spreadInsert inserts the default for a key a row leaves out', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await postgres.query(
    "CREATE TABLE posts (id serial primary key, title text NOT NULL DEFAULT 'untitled', body text)",
  );

  const { rows } = await postgres.query<{
    id: number;
    title: string;
    body: string | null;
  }>(
    sql`INSERT INTO posts ${sql.spreadInsert<{
      title?: string;
      body?: string | null;
    }>([
      { body: 'a' },
      { title: 'B', body: null },
      { title: undefined },
      {},
    ])} RETURNING *`,
  );

  expect(rows).toEqual([
    { id: 1, title: 'untitled', body: 'a' },
    { id: 2, title: 'B', body: null },
    { id: 3, title: 'untitled', body: null },
    { id: 4, title: 'untitled', body: null },
  ]);
});

test('postgres.first', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await postgres.query(
    'CREATE TABLE posts (id serial primary key, title varchar(255))',
  );

  await postgres.insert(
    sql`INSERT INTO posts ${sql.spreadInsert([
      { title: 'ABC' },
      { title: 'ABC' },
      { title: null },
    ])}`,
  );

  const result = await postgres.first<{ id: number; title: string }>(
    sql`SELECT * FROM posts WHERE title = 'ABC' ORDER BY id DESC`,
  );

  expect(result).toEqual({
    id: 2,
    title: 'ABC',
  });
});

test('postgres.all', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await postgres.query(
    sql`CREATE TABLE posts (id serial primary key, title varchar(255))`,
  );

  await postgres.insert(sql`INSERT INTO posts (title) VALUES ('ABC'), ('ABC')`);

  const result = await postgres.all<{ id: number; title: string }>(
    sql`SELECT * FROM posts WHERE title = 'ABC' ORDER BY id DESC`,
  );

  expect(result).toEqual([
    {
      id: 2,
      title: 'ABC',
    },
    {
      id: 1,
      title: 'ABC',
    },
  ]);

  expect(
    await postgres.all(sql`SELECT * FROM posts WHERE title = 'CBA'`),
  ).toEqual([]);
});

test('postgres error classification', async () => {
  const cases = [
    ['23505', UniqueViolationError],
    ['23503', ForeignKeyViolationError],
    ['23502', NotNullViolationError],
    ['23514', CheckViolationError],
    ['40001', SerializationFailureError],
    ['40P01', DeadlockDetectedError],
    ['99999', PostgresError],
  ] as const;

  for (const [code, ErrorClass] of cases) {
    const connection = new Connection(
      {
        query: async () => {
          const error = new Error('postgres failure');
          Object.assign(error, {
            code,
            detail: 'extra detail',
          });
          throw error;
        },
      } as any,
      {},
    );

    try {
      await connection.query('SELECT 1');
      throw new Error('Expected query to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(ErrorClass);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toEqual(
        'postgres failure: extra detail',
      );
      expect((error as Error & { cause?: unknown }).cause).toBeInstanceOf(
        Error,
      );
    }
  }
});

test('postgres leaves non-pg errors untouched', async () => {
  const error = new TypeError('plain failure');
  const connection = new Connection(
    {
      query: async () => {
        throw error;
      },
    } as any,
    {},
  );

  await expect(connection.query('SELECT 1')).rejects.toBe(error);
});

test('postgres.insert', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await postgres.query(sql`
    CREATE TABLE posts (
      id serial primary key,
      title varchar(255)
    )
  `);

  const result = await postgres.insert(
    sql`INSERT INTO posts (title) VALUES ('Hello World'), ('Goodbye') RETURNING *`,
  );

  expect(result.rowCount).toEqual(2);
  expect(result.rows).toEqual([
    { id: 1, title: 'Hello World' },
    { id: 2, title: 'Goodbye' },
  ]);

  const insert = () => {
    return postgres.insert(
      sql`INSERT INTO posts (id, title) VALUES (${result.rows[0].id}, 'Hello World') RETURNING *`,
    );
  };

  await expect(insert()).rejects.toThrow(IntegrityError);
});

test('postgres.transaction commits, and nests with savepoints', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await postgres.query(sql`
    CREATE TABLE posts (
      id serial primary key,
      title varchar(255)
    )
  `);

  expect(postgres.getCurrentTransaction()).toEqual(null);

  let committedTx = null as ReturnType<typeof postgres.getCurrentTransaction>;

  try {
    await postgres.transaction(async () => {
      committedTx = postgres.getCurrentTransaction();
      await postgres.insert(
        "INSERT INTO posts (id, title) VALUES (1, 'Hello World')",
      );
      await postgres.insert(
        "INSERT INTO posts (id, title) VALUES (2, 'Hello World')",
      );

      try {
        await postgres.transaction(async () => {
          await postgres.insert(
            "INSERT INTO posts (id, title) VALUES (3, 'Hello World')",
          );
          throw new Error('should rollback');
        });
      } catch {}

      expect(committedTx?.savepoints.length).toEqual(0);
    });
  } catch {}

  expect(committedTx?.isCommitted).toEqual(true);
  expect(committedTx?.isRolledBack).toEqual(false);

  await postgres.transaction(async () => {
    const tx1 = postgres.getCurrentTransaction();

    expect(tx1?.savepoints.length).toEqual(0);

    await postgres.transaction(async () => {
      const tx2 = postgres.getCurrentTransaction();

      expect(tx2?.savepoints.length).toEqual(1);

      await postgres.transaction(async () => {
        const tx3 = postgres.getCurrentTransaction();

        expect(tx3?.savepoints.length).toEqual(2);
      });
    });

    const tx4 = postgres.getCurrentTransaction();

    expect(tx4?.savepoints.length).toEqual(0);

    try {
      await postgres.transaction(async () => {
        const tx5 = postgres.getCurrentTransaction();

        expect(tx5?.savepoints.length).toEqual(1);

        throw new Error('nested rollback');
      });
    } catch {}

    const tx6 = postgres.getCurrentTransaction();

    expect(tx6?.savepoints.length).toEqual(0);
  });

  expect((await postgres.all(sql`SELECT * FROM posts`)).length).toEqual(2);
});

test('postgres.transaction cleans up savepoints after deep nested rollback', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await postgres.query(sql`
    CREATE TABLE posts (
      id serial primary key,
      title varchar(255)
    )
  `);

  await postgres.transaction(async () => {
    const tx = postgres.getCurrentTransaction();

    expect(tx?.savepoints.length).toEqual(0);

    await postgres.transaction(async () => {
      expect(tx?.savepoints).toEqual(['sp_1']);

      try {
        await postgres.transaction(async () => {
          await postgres.insert(
            "INSERT INTO posts (title) VALUES ('deep rollback')",
          );

          expect(tx?.savepoints).toEqual(['sp_1', 'sp_2']);

          throw new Error('rollback inner-most');
        });
      } catch {}

      expect(tx?.savepoints).toEqual(['sp_1']);
      expect(
        await postgres.first(
          sql`SELECT * FROM posts WHERE title = 'deep rollback'`,
        ),
      ).toEqual(null);
    });

    expect(tx?.savepoints.length).toEqual(0);
  });
});

test('postgres.transaction manual savepoint methods keep bookkeeping in sync', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await postgres.query(sql`
    CREATE TABLE posts (
      id serial primary key,
      title varchar(255)
    )
  `);

  await postgres.transaction(async () => {
    const tx = postgres.getCurrentTransaction();

    expect(tx).not.toEqual(null);
    expect(tx?.savepoints).toEqual([]);

    const savepoint1 = await tx!.createSavepoint();

    expect(savepoint1).toEqual('sp_1');
    expect(tx?.savepoints).toEqual(['sp_1']);

    await postgres.insert(
      "INSERT INTO posts (title) VALUES ('before rollback')",
    );

    const savepoint2 = await tx!.createSavepoint();

    expect(savepoint2).toEqual('sp_2');
    expect(tx?.savepoints).toEqual(['sp_1', 'sp_2']);

    await postgres.insert(
      "INSERT INTO posts (title) VALUES ('after rollback')",
    );

    // Postgres keeps the savepoint that was rolled back to
    await tx!.rollbackToSavepoint(savepoint2);

    expect(tx?.savepoints).toEqual(['sp_1', 'sp_2']);

    expect(
      await postgres.first(
        sql`SELECT * FROM posts WHERE title = 'after rollback'`,
      ),
    ).toEqual(null);
    expect(
      await postgres.first(
        sql`SELECT * FROM posts WHERE title = 'before rollback'`,
      ),
    ).toEqual({
      id: 1,
      title: 'before rollback',
    });

    // Releasing a savepoint also releases the ones created after it
    await tx!.releaseSavepoint(savepoint1);

    expect(tx?.savepoints).toEqual([]);

    const savepoint3 = await tx!.createSavepoint();

    expect(savepoint3).toEqual('sp_1');
    await expect(tx!.query('RELEASE SAVEPOINT sp_2')).rejects.toThrow(
      'savepoint "sp_2" does not exist',
    );

    await tx!.rollbackToSavepoint(savepoint3);
    await tx!.releaseSavepoint(savepoint3);
  });
});

test('postgres.transaction context flags are visible inside the callback and finalized after exit', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  let tx = null as ReturnType<typeof postgres.getCurrentTransaction>;

  await postgres.transaction(async () => {
    tx = postgres.getCurrentTransaction();

    expect(tx?.isCommitted).toEqual(false);
    expect(tx?.isRolledBack).toEqual(false);
  });

  expect(tx?.isCommitted).toEqual(true);
  expect(tx?.isRolledBack).toEqual(false);
});

test('postgres.transaction keeps contexts isolated between instances', async () => {
  await using firstHandle = await createTestPostgres();
  await using secondHandle = await createTestPostgres();
  const first = firstHandle.postgres;
  const second = secondHandle.postgres;

  const firstDatabase = await first.get<{ name: string }>(
    'SELECT current_database() AS name',
  );
  const secondDatabase = await second.get<{ name: string }>(
    'SELECT current_database() AS name',
  );

  await first.transaction(async () => {
    expect(first.getCurrentTransaction()).not.toBeNull();
    expect(second.getCurrentTransaction()).toBeNull();

    await second.transaction(async () => {
      expect(first.getCurrentTransaction()).not.toBeNull();
      expect(second.getCurrentTransaction()).not.toBeNull();

      await expect(
        first.get<{ name: string }>('SELECT current_database() AS name'),
      ).resolves.toEqual(firstDatabase);
      await expect(
        second.get<{ name: string }>('SELECT current_database() AS name'),
      ).resolves.toEqual(secondDatabase);
    });

    expect(first.getCurrentTransaction()).not.toBeNull();
    expect(second.getCurrentTransaction()).toBeNull();
  });
});

test('postgres.transaction preserves the original error when rollback fails', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  let tx = null as ReturnType<typeof postgres.getCurrentTransaction>;
  let release!: ReturnType<typeof vi.spyOn>;

  await expect(
    postgres.transaction(async () => {
      tx = postgres.getCurrentTransaction();
      release = vi.spyOn(tx!.client, 'release');
      const originalQuery = tx!.query.bind(tx);
      tx!.trace({ step: 'outOfModel', reason: 'query() is mocked' });
      vi.spyOn(tx!, 'query').mockImplementation(async (...args) => {
        if (args[0] === 'ROLLBACK') {
          throw new Error('rollback failed');
        }
        return await originalQuery(...args);
      });
      throw new Error('callback failed');
    }),
  ).rejects.toSatisfy((error) => {
    expect(error).toBeInstanceOf(TransactionCleanupError);
    expect(error).toMatchObject({
      message: 'Transaction failed and rollback also failed.',
      cause: expect.objectContaining({
        message: 'callback failed',
      }),
      originalError: expect.objectContaining({
        message: 'callback failed',
      }),
      cleanupError: expect.objectContaining({
        message: 'rollback failed',
      }),
    });

    return true;
  });

  // The transaction is still open, so the connection must not be used again
  expect(release).toHaveBeenCalledWith(true);
  await expect(
    postgres.get('SELECT pg_current_xact_id_if_assigned() AS xid'),
  ).resolves.toEqual({ xid: null });
});

test('postgres.transaction preserves the original error when savepoint rollback fails', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await expect(
    postgres.transaction(async () => {
      const tx = postgres.getCurrentTransaction();
      const originalQuery = tx!.query.bind(tx);
      tx!.trace({ step: 'outOfModel', reason: 'query() is mocked' });
      vi.spyOn(tx!, 'query').mockImplementation(async (...args) => {
        if (
          typeof args[0] === 'string' &&
          args[0].startsWith('ROLLBACK TO SAVEPOINT')
        ) {
          throw new Error('savepoint rollback failed');
        }
        return await originalQuery(...args);
      });

      await postgres.transaction(async () => {
        throw new Error('nested callback failed');
      });
    }),
  ).rejects.toSatisfy((error) => {
    expect(error).toBeInstanceOf(TransactionCleanupError);
    expect(error).toMatchObject({
      message:
        'Nested transaction failed and rollback to savepoint also failed.',
      cause: expect.objectContaining({
        message: 'nested callback failed',
      }),
      originalError: expect.objectContaining({
        message: 'nested callback failed',
      }),
      cleanupError: expect.objectContaining({
        message: 'savepoint rollback failed',
      }),
    });

    return true;
  });
});

test('postgres.transaction queues concurrent queries', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await postgres.query(
    'CREATE TABLE posts (id serial primary key, title text)',
  );

  const insert = (title: string, sleep = 0) =>
    postgres.get<{ title: string }>(
      sql`INSERT INTO posts (title) SELECT ${title} FROM pg_sleep(${sleep}) RETURNING title`,
    );

  const result = await postgres.transaction(async () => {
    return await Promise.all([
      insert('First', 0.05),
      insert('Second'),
      postgres.transaction(async () => {
        // Inside of a nested transaction too
        return await Promise.all([insert('Third', 0.02), insert('Fourth')]);
      }),
    ]).catch((error) => error);
  });

  // The nested transaction started while the inserts ran
  expect(result).toBeInstanceOf(ConcurrentTransactionQueryError);
  expect(await postgres.all('SELECT title FROM posts ORDER BY id')).toEqual([
    { title: 'First' },
    { title: 'Second' },
  ]);

  await postgres.query('TRUNCATE posts');
  await postgres.transaction(async () => {
    expect(
      await Promise.all([insert('First', 0.05), insert('Second')]),
    ).toEqual([{ title: 'First' }, { title: 'Second' }]);

    await postgres.transaction(async () => {
      await Promise.all([insert('Third', 0.02), insert('Fourth')]);
    });
  });

  // They run in the order they started
  expect(await postgres.all('SELECT id, title FROM posts ORDER BY id')).toEqual(
    [
      { id: 3, title: 'First' },
      { id: 4, title: 'Second' },
      { id: 5, title: 'Third' },
      { id: 6, title: 'Fourth' },
    ],
  );

  // A failed query aborts the transaction, like when each is awaited
  await expect(
    postgres.transaction(async () => {
      await Promise.all([
        insert('Saved?'),
        postgres.query('SELECT 1 / 0'),
        insert('Ignored'),
      ]);
    }),
  ).rejects.toThrow('division by zero');
  expect(await postgres.all('SELECT title FROM posts')).toHaveLength(4);
});

test('postgres.transaction keeps queries from outside out of a nested transaction', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await postgres.query('CREATE TABLE posts (title text)');
  const insert = (title: string) =>
    postgres.query(sql`INSERT INTO posts (title) VALUES (${title})`);

  await postgres.transaction(async () => {
    const nested = deferred();
    // A query that starts while a nested transaction runs is refused, also
    // while the nested transaction waits for something else.
    const [outside, inside] = await Promise.allSettled([
      (async () => {
        await nested.promise;
        await insert('Outside');
      })(),
      postgres.transaction(async () => {
        await insert('Inside');
        nested.resolve();
        await new Promise((resolve) => setTimeout(resolve, 20));
        throw new Error('Roll back the nested transaction');
      }),
    ]);

    expect(outside).toMatchObject({
      reason: expect.any(ConcurrentTransactionQueryError),
    });
    expect(inside).toMatchObject({
      reason: { message: 'Roll back the nested transaction' },
    });

    // Two nested transactions can not run at the same time
    const [first, second] = await Promise.allSettled([
      postgres.transaction(() => insert('First')),
      postgres.transaction(() => insert('Second')),
    ]);

    expect(first.status).toEqual('fulfilled');
    expect(second).toMatchObject({
      reason: expect.any(ConcurrentTransactionQueryError),
    });

    // Not even when it waits for the other one
    const [, waiting] = await Promise.allSettled([
      postgres.transaction(() => insert('Third')),
      postgres.transaction(() => insert('Fourth')),
    ]);

    expect(waiting).toMatchObject({
      reason: expect.any(ConcurrentTransactionQueryError),
    });

    // The transaction still works afterwards
    await insert('After');
  });

  expect(await postgres.all('SELECT title FROM posts')).toEqual([
    { title: 'First' },
    { title: 'Third' },
    { title: 'After' },
  ]);
});

test('postgres.transaction keeps queries from outside out of a nested transaction while it rolls back', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await postgres.query('CREATE TABLE posts (title text)');
  const insert = (title: string) =>
    postgres.query(sql`INSERT INTO posts (title) VALUES (${title})`);

  await postgres.transaction(async () => {
    const failed = deferred();
    const [nested, outside] = await Promise.allSettled([
      postgres.transaction(async () => {
        try {
          // The error rejects Promise.all while the queries still run
          await Promise.all([
            postgres.query('SELECT pg_sleep(0.1)'),
            Promise.reject(new Error('Not a query error')),
            insert('Inside'),
          ]);
        } finally {
          failed.resolve();
        }
      }),
      (async () => {
        await failed.promise;
        await new Promise((resolve) => setImmediate(resolve));
        await insert('Outside');
      })(),
    ]);

    expect(nested).toMatchObject({ reason: { message: 'Not a query error' } });
    expect(outside).toMatchObject({
      reason: expect.any(ConcurrentTransactionQueryError),
    });
  });

  expect(await postgres.all('SELECT title FROM posts')).toEqual([]);
});

test('postgres.transaction rejects queries after a nested transaction is finished', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await postgres.transaction(async () => {
    const finished = deferred();
    let strayQuery!: Promise<unknown>;
    let strayHook!: Promise<unknown>;
    await postgres.transaction(async () => {
      strayQuery = finished.promise.then(() => postgres.query('SELECT 1'));
      strayHook = finished.promise.then(() => postgres.onCommit(() => {}));
    });
    finished.resolve();

    await expect(strayQuery).rejects.toThrow(TransactionFinishedError);
    await expect(strayHook).rejects.toThrow(
      'The nested transaction is already finished. Call onCommit() before its callback returns.',
    );

    let strayTransaction!: Promise<unknown>;

    await expect(
      postgres.transaction(async () => {
        // Not awaited, so it ends after the transaction around it
        strayTransaction = postgres
          .transaction(async () => {
            await finished.promise;
            await postgres.query('SELECT 1');
          })
          .catch((error: unknown) => error);
      }),
    ).rejects.toThrow(ConcurrentTransactionQueryError);
    expect(await strayTransaction).toMatchObject({
      originalError: expect.any(TransactionFinishedError),
    });
    expect(postgres.getCurrentTransaction()?.savepoints).toEqual([]);
    expect(await postgres.get('SELECT 1 AS n')).toEqual({ n: 1 });
  });
});

test('postgres.transaction rolls back when a nested transaction still runs as its callback returns', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await postgres.query('CREATE TABLE posts (title text)');
  const insert = (title: string) =>
    postgres.query(sql`INSERT INTO posts (title) VALUES (${title})`);
  const hook = vi.fn();

  // COMMIT would save the first insert of the nested transaction, and run
  // its hook, also when it fails later.
  const wrote = deferred();
  const later = deferred();
  let stray!: Promise<unknown>;

  await expect(
    postgres.transaction(async () => {
      await insert('Outer');
      stray = postgres.transaction(async () => {
        await insert('Nested');
        await postgres.onCommit(hook);
        wrote.resolve();
        await later.promise;
        await insert('Nested, later');
      });
      await wrote.promise;
    }),
  ).rejects.toThrow(
    'A nested postgres.transaction() still ran when the callback around it returned, so it was rolled back. Await every nested postgres.transaction().',
  );

  later.resolve();

  await expect(stray).rejects.toMatchObject({
    originalError: expect.any(TransactionFinishedError),
  });
  expect(hook).not.toHaveBeenCalled();
  expect(await postgres.all('SELECT title FROM posts')).toEqual([]);

  // The same in a nested transaction: its savepoint is rolled back, not
  // released with the other one in it.
  const outerHook = vi.fn();
  await postgres.transaction(async () => {
    const wroteDeeper = deferred();
    const laterDeeper = deferred();
    let deeper!: Promise<unknown>;

    await expect(
      postgres.transaction(async () => {
        await insert('Nested');
        deeper = postgres.transaction(async () => {
          await insert('Deeper');
          await postgres.onCommit(hook);
          wroteDeeper.resolve();
          await laterDeeper.promise;
        });
        await wroteDeeper.promise;
      }),
    ).rejects.toThrow(ConcurrentTransactionQueryError);

    laterDeeper.resolve();

    await expect(deeper).rejects.toBeInstanceOf(TransactionCleanupError);
    expect(postgres.getCurrentTransaction()?.savepoints).toEqual([]);

    await insert('Outer');
    await postgres.onCommit(outerHook);
  });

  expect(hook).not.toHaveBeenCalled();
  expect(outerHook).toHaveBeenCalledOnce();
  expect(await postgres.all('SELECT title FROM posts')).toEqual([
    { title: 'Outer' },
  ]);
});

describe('a callback returns after the last query of a nested transaction it did not await, but before that one is done', () => {
  /** Resolves in the same tick as the next result of a `kind` query. */
  function nextResult(kind: string) {
    const { promise, resolve } = deferred();
    const listener = (message: unknown) => {
      const event = message as TransactionTraceEvent;

      if (event.step === 'queryDone' && event.kind === kind) {
        transactionTraceChannel.unsubscribe(listener);
        resolve();
      }
    };
    transactionTraceChannel.subscribe(listener);
    return promise;
  }

  test('rolls back the top-level transaction', async () => {
    await using handle = await createTestPostgres();
    const { postgres } = handle;
    await postgres.query('CREATE TABLE posts (title text)');
    const hook = vi.fn();
    let stray!: Promise<unknown>;

    await expect(
      postgres.transaction(async () => {
        const released = nextResult('RELEASE');
        stray = postgres.transaction(async () => {
          await postgres.query("INSERT INTO posts (title) VALUES ('Nested')");
          await postgres.onCommit(hook);
        });
        await released;
      }),
    ).rejects.toThrow(ConcurrentTransactionQueryError);

    await stray;

    expect(hook).not.toHaveBeenCalled();
    expect(await postgres.all('SELECT title FROM posts')).toEqual([]);
  });

  test('rolls back the nested transaction around it', async () => {
    await using handle = await createTestPostgres();
    const { postgres } = handle;
    await postgres.query('CREATE TABLE posts (title text)');
    const hook = vi.fn();
    let stray!: Promise<unknown>;

    await postgres.transaction(async () => {
      await postgres.query("INSERT INTO posts (title) VALUES ('Outer')");

      await expect(
        postgres.transaction(async () => {
          const released = nextResult('RELEASE');
          stray = postgres.transaction(async () => {
            await postgres.query("INSERT INTO posts (title) VALUES ('Nested')");
            await postgres.onCommit(hook);
          });
          await released;
        }),
      ).rejects.toThrow(ConcurrentTransactionQueryError);

      await stray;
    });

    expect(hook).not.toHaveBeenCalled();
    expect(await postgres.all('SELECT title FROM posts')).toEqual([
      { title: 'Outer' },
    ]);
  });

  // Found by the simulation
  test('sends nothing more on a broken connection', async () => {
    await using handle = await createTestPostgres({
      max: 1,
      query_timeout: 50,
    });
    const { postgres } = handle;
    const onLogStatement = vi.fn();
    let stray!: Promise<unknown>;

    await expect(
      postgres.transaction(async () => {
        await expect(
          postgres.transaction(async () => {
            const tx = postgres.getCurrentTransaction()!;
            tx.options.onLogStatement = onLogStatement;

            await expect(
              postgres.query('SELECT pg_sleep(0.2)'),
            ).rejects.toThrow('Query read timeout');

            const refused = nextResult('SAVEPOINT');
            stray = postgres.transaction(async () => {});
            stray.catch(() => {});
            await refused;
          }),
        ).rejects.toThrow(ConcurrentTransactionQueryError);

        // The outer transaction can go on, but nothing is sent.
        await postgres.transaction(async () => {});
      }),
    ).rejects.toThrow(TransactionAbortedError);
    await expect(stray).rejects.toThrow(TransactionAbortedError);

    expect(onLogStatement.mock.calls.map(([text]) => text)).toEqual([
      'SELECT pg_sleep(0.2)',
    ]);
  });
});

test('postgres.transaction rolls back when its callback throws while a nested transaction starts', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  // The nested transaction creates its savepoint while the callback around
  // it throws. It starts, but the transaction is finishing, so its query is
  // refused, and so is ROLLBACK TO SAVEPOINT. Found by the simulation.
  let stray!: Promise<unknown>;

  await expect(
    postgres.transaction(async () => {
      stray = postgres.transaction(async () => {
        await postgres.query('SELECT 1');
      });
      stray.catch(() => {});
      throw new Error('Callback failed');
    }),
  ).rejects.toThrow('Callback failed');
  await expect(stray).rejects.toMatchObject({
    originalError: expect.any(TransactionFinishedError),
    cleanupError: expect.any(TransactionFinishedError),
  });
});

test('postgres.transaction keeps the savepoints when query() is wrapped', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  const hook = vi.fn();
  let inNested: string[] = [];
  let after: string[] = [];
  await postgres.transaction(async () => {
    const tx = postgres.getCurrentTransaction()!;
    tx.trace({ step: 'outOfModel', reason: 'query() is mocked' });
    const originalQuery = tx.query.bind(tx);
    // Awaits before it passes the call on
    vi.spyOn(tx, 'query').mockImplementation(async (...args) => {
      await Promise.resolve();
      return await originalQuery(...args);
    });

    await expect(
      postgres.transaction(async () => {
        inNested = [...tx.savepoints];
        await postgres.onCommit(hook);
        throw new Error('Nested');
      }),
    ).rejects.toThrow('Nested');

    after = [...tx.savepoints];
  });

  expect(inNested).toEqual(['sp_1']);
  expect(after).toEqual([]);
  expect(hook).not.toHaveBeenCalled();
});

test('postgres.transaction can run queries after a savepoint failed to start', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await postgres.transaction(async () => {
    const tx = postgres.getCurrentTransaction()!;
    tx.trace({ step: 'outOfModel', reason: 'SAVEPOINT is mocked' });
    vi.spyOn(tx, 'runSavepoint').mockRejectedValueOnce(
      new Error('No savepoint'),
    );

    await expect(postgres.transaction(async () => {})).rejects.toThrow(
      'No savepoint',
    );
    expect(await postgres.get('SELECT 1 AS n')).toEqual({ n: 1 });
  });
});

test('postgres.transaction does not send queued queries after a query_timeout', async () => {
  await using handle = await createTestPostgres({ max: 1, query_timeout: 50 });
  const { postgres } = handle;

  const onLogStatement = vi.fn();
  let queued!: PromiseSettledResult<unknown>;

  await expect(
    postgres.transaction(async () => {
      const tx = postgres.getCurrentTransaction()!;
      tx.options.onLogStatement = onLogStatement;
      [, queued] = await Promise.allSettled([
        postgres.query('SELECT pg_sleep(0.2)'),
        postgres.query('SELECT 1'),
      ]);
    }),
  ).rejects.toThrow(TransactionAbortedError);

  expect(queued).toMatchObject({
    reason: expect.objectContaining({
      name: 'TransactionAbortedError',
      cause: expect.objectContaining({ message: 'Query read timeout' }),
    }),
  });
  expect(onLogStatement.mock.calls.map(([text]) => text)).toEqual([
    'SELECT pg_sleep(0.2)',
  ]);
});

test('postgres.transaction rejects queries after the transaction is finished', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  const finished = deferred();
  let strayQuery!: Promise<unknown>;

  await postgres.transaction(async () => {
    strayQuery = finished.promise.then(() => postgres.query('SELECT 1'));
  });
  finished.resolve();

  await expect(strayQuery).rejects.toThrow(TransactionFinishedError);
});

test('postgres.transaction fails when a caught query error made postgres roll back', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await postgres.query('CREATE TABLE posts (id int primary key)');

  let tx = null as ReturnType<typeof postgres.getCurrentTransaction>;

  // Postgres answers COMMIT with ROLLBACK here, and does not report an error.
  await expect(
    postgres.transaction(async () => {
      tx = postgres.getCurrentTransaction();
      await postgres.insert('INSERT INTO posts (id) VALUES (1)');
      try {
        await postgres.insert('INSERT INTO posts (id) VALUES (1)');
      } catch {}
      // Postgres ignores this one, and its error is not the interesting one
      await postgres
        .insert('INSERT INTO posts (id) VALUES (2)')
        .catch(() => {});
    }),
  ).rejects.toSatisfy((error) => {
    expect(error).toBeInstanceOf(TransactionAbortedError);
    expect((error as Error).cause).toBeInstanceOf(UniqueViolationError);

    return true;
  });

  expect(tx?.isCommitted).toEqual(false);
  expect(tx?.isRolledBack).toEqual(true);
  expect(await postgres.all('SELECT * FROM posts')).toEqual([]);
});

test('postgres.transaction commits after a failed nested transaction', async () => {
  const statements: string[] = [];
  await using handle = await createTestPostgres({
    onLogStatement: (statement) => {
      statements.push(
        typeof statement === 'string' ? statement : statement.text,
      );
    },
  });
  const { postgres } = handle;

  await postgres.query('CREATE TABLE posts (id int primary key)');
  statements.length = 0;

  await postgres.transaction(async () => {
    const tx = postgres.getCurrentTransaction();

    for (const id of [1, 1, 2]) {
      await postgres
        .transaction(() =>
          postgres.insert(sql`INSERT INTO posts (id) VALUES (${id})`),
        )
        .catch((error) => expect(error).toBeInstanceOf(UniqueViolationError));

      expect(tx?.abortError).toEqual(null);
      expect(tx?.savepoints).toEqual([]);
    }
  });
  const statementsInTransaction = [...statements];

  expect(await postgres.all('SELECT * FROM posts ORDER BY id')).toEqual([
    { id: 1 },
    { id: 2 },
  ]);

  // The savepoint of the failed nested transaction is released, so the
  // subtransactions do not pile up for the rest of the transaction.
  expect(statementsInTransaction).toEqual([
    'BEGIN',
    'SAVEPOINT sp_1',
    'INSERT INTO posts (id) VALUES ($1)',
    'RELEASE SAVEPOINT sp_1',
    'SAVEPOINT sp_1',
    'INSERT INTO posts (id) VALUES ($1)',
    'ROLLBACK TO SAVEPOINT sp_1',
    'RELEASE SAVEPOINT sp_1',
    'SAVEPOINT sp_1',
    'INSERT INTO posts (id) VALUES ($1)',
    'RELEASE SAVEPOINT sp_1',
    'COMMIT',
  ]);
});

test('postgres.onCommit runs hooks after the commit, in order', async () => {
  await using handle = await createTestPostgres({ max: 1 });
  const { postgres } = handle;

  await postgres.query('CREATE TABLE posts (id int primary key)');

  const calls: string[] = [];
  // Without a transaction, the hook runs now.
  await postgres.onCommit(() => {
    calls.push('now');
  });

  expect(calls).toEqual(['now']);

  const result = await postgres.transaction(async () => {
    await postgres.insert('INSERT INTO posts (id) VALUES (1)');
    await postgres.onCommit(async () => {
      // The transaction is over, and its connection is back in the pool,
      // which has room for only one.
      expect(postgres.getCurrentTransaction()).toBeNull();
      expect(await postgres.all('SELECT * FROM posts')).toEqual([{ id: 1 }]);

      calls.push('first');
      // A hook in a hook runs now.
      await postgres.onCommit(() => {
        calls.push('inner');
      });
    });
    await postgres.onCommit(() => {
      calls.push('second');
    });

    expect(calls).toEqual(['now']);

    return 'done';
  });

  expect(result).toEqual('done');
  expect(calls).toEqual(['now', 'first', 'inner', 'second']);
});

test('postgres.onCommit drops the hooks of what is rolled back', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await postgres.query('CREATE TABLE posts (id int primary key)');

  const calls: string[] = [];
  const hook = (name: string) => () => {
    calls.push(name);
  };

  await expect(
    postgres.transaction(async () => {
      await postgres.onCommit(hook('rolled back'));
      throw new Error('Nope');
    }),
  ).rejects.toThrow('Nope');

  // Postgres answers COMMIT with ROLLBACK after a caught query error.
  await expect(
    postgres.transaction(async () => {
      await postgres.onCommit(hook('aborted'));
      await postgres.query('SELECT 1 / 0').catch(() => {});
    }),
  ).rejects.toThrow(TransactionAbortedError);

  await postgres.transaction(async () => {
    await postgres.onCommit(hook('outer'));
    await postgres.transaction(async () => {
      await postgres.onCommit(hook('nested'));
      await postgres.transaction(() => postgres.onCommit(hook('deeper')));
    });
    await postgres
      .transaction(async () => {
        await postgres.onCommit(hook('failed nested'));
        await postgres.transaction(() =>
          postgres.onCommit(hook('in failed nested')),
        );
        await postgres.query('SELECT 1 / 0');
      })
      .catch(() => {});
    await postgres.onCommit(hook('last'));

    expect(calls).toEqual([]);
  });

  expect(calls).toEqual(['outer', 'nested', 'deeper', 'last']);
});

test('postgres.onCommit follows the manual savepoint methods', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  const calls: string[] = [];
  const hook = (name: string) => () => {
    calls.push(name);
  };

  await postgres.transaction(async () => {
    const tx = postgres.getCurrentTransaction()!;
    await postgres.onCommit(hook('a'));
    const savepoint1 = await tx.createSavepoint();
    await postgres.onCommit(hook('b'));
    const savepoint2 = await tx.createSavepoint();
    await postgres.onCommit(hook('c'));
    await tx.createSavepoint();
    await postgres.onCommit(hook('d'));

    // Postgres keeps the savepoint, so hooks added after it still count.
    await tx.rollbackToSavepoint(savepoint2);
    await postgres.onCommit(hook('e'));

    // Releasing sp_1 also releases sp_2, and keeps their hooks.
    await tx.releaseSavepoint(savepoint1);
    await postgres.onCommit(hook('f'));
  });

  expect(calls).toEqual(['a', 'b', 'e', 'f']);
});

test('postgres.onCommit runs every hook when some fail', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await postgres.query('CREATE TABLE posts (id int primary key)');

  const calls: string[] = [];
  // A hook's own Postgres error must not look like a failed transaction.
  const serializationFailure = new SerializationFailureError('In the hook', {
    code: '40001',
  });

  await expect(
    postgres.transaction(async () => {
      await postgres.insert('INSERT INTO posts (id) VALUES (1)');
      await postgres.onCommit(() => {
        throw serializationFailure;
      });
      await postgres.onCommit(() => {
        calls.push('after');
      });
    }),
  ).rejects.toSatisfy((error) => {
    expect(error).toBeInstanceOf(CommitHookError);
    expect(error).not.toBeInstanceOf(PostgresError);
    expect((error as CommitHookError).name).toEqual('CommitHookError');
    expect((error as CommitHookError).message).toEqual(
      '1 onCommit() hook(s) failed after the transaction was committed.',
    );
    expect((error as CommitHookError).errors).toEqual([serializationFailure]);

    return true;
  });
  expect(calls).toEqual(['after']);
  // The data is saved anyway.
  expect(await postgres.all('SELECT * FROM posts')).toEqual([{ id: 1 }]);

  await expect(
    postgres.transaction(async () => {
      await postgres.onCommit(() => Promise.reject(new Error('First')));
      await postgres.onCommit(() => Promise.reject(new Error('Second')));
    }),
  ).rejects.toSatisfy((error) => {
    expect(error).toBeInstanceOf(CommitHookError);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).message).toEqual(
      '2 onCommit() hook(s) failed after the transaction was committed.',
    );
    expect(
      (error as AggregateError).errors.map((cause: Error) => cause.message),
    ).toEqual(['First', 'Second']);

    return true;
  });

  // Without a transaction, the error goes to the caller.
  await expect(
    postgres.onCommit(() => Promise.reject(new Error('Now'))),
  ).rejects.toThrow('Now');
});

test('postgres.onCommit refuses hooks after the transaction is finished', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  const finished = deferred();
  let strayHook!: Promise<unknown>;
  const hook = vi.fn();

  await postgres.transaction(async () => {
    strayHook = finished.promise.then(() => postgres.onCommit(hook));
  });
  finished.resolve();

  await expect(strayHook).rejects.toThrow(TransactionFinishedError);
  expect(hook).not.toHaveBeenCalled();

  // Also while COMMIT waits for the last queries
  let lateHook!: Promise<unknown>;
  await postgres.transaction(async () => {
    const slow = postgres.query('SELECT pg_sleep(0.05)');
    lateHook = slow
      .then(() => postgres.onCommit(hook))
      .catch((error: unknown) => error);
  });

  expect(await lateHook).toMatchObject({
    name: 'TransactionFinishedError',
    message:
      'The transaction is already finished. Call onCommit() before the transaction callback returns.',
  });
  expect(hook).not.toHaveBeenCalled();
});

test('postgres.onCommit refuses hooks from outside of a nested transaction while it runs', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  const hook = vi.fn();
  await postgres.transaction(async () => {
    const started = deferred();
    const [outside, nested] = await Promise.allSettled([
      (async () => {
        await started.promise;
        // In the savepoint, the hook would be dropped with it
        await postgres.onCommit(hook);
      })(),
      postgres.transaction(async () => {
        started.resolve();
        await new Promise((resolve) => setTimeout(resolve, 20));
        throw new Error('Roll back the nested transaction');
      }),
    ]);

    expect(outside).toMatchObject({
      reason: expect.objectContaining({
        name: 'ConcurrentTransactionQueryError',
        message:
          'onCommit() was called outside of a nested transaction while it runs. Await the nested postgres.transaction() first.',
      }),
    });
    expect(nested.status).toEqual('rejected');

    await postgres.onCommit(hook);
  });

  expect(hook).toHaveBeenCalledOnce();
});

test('postgres.onCommit belongs to the transaction of its own instance', async () => {
  await using firstHandle = await createTestPostgres();
  await using secondHandle = await createTestPostgres();
  const first = firstHandle.postgres;
  const second = secondHandle.postgres;

  const calls: string[] = [];
  await second.transaction(async () => {
    await first.onCommit(() => {
      calls.push('first');
    });
    await second.onCommit(() => {
      calls.push('second');
    });

    expect(calls).toEqual(['first']);
  });

  expect(calls).toEqual(['first', 'second']);
});

test('postgres.transaction survives a lost connection', async () => {
  const onError = vi.fn();
  await using handle = await createTestPostgres({ onError });
  const { postgres } = handle;

  await expect(
    postgres.transaction(async () => {
      const { pid } = await postgres.get<{ pid: number }>(
        'SELECT pg_backend_pid() AS pid',
      );
      await postgres
        .getCurrentPool()
        .query('SELECT pg_terminate_backend($1)', [pid]);
      // Without an error listener on the client, this crashes the process
      await vi.waitFor(() => expect(onError).toHaveBeenCalled());
      await postgres.query('SELECT 1');
    }),
  ).rejects.toThrow(
    'Client has encountered a connection error and is not queryable',
  );

  expect(onError).toHaveBeenCalledWith(
    expect.objectContaining({ code: '57P01' }),
    postgres.getCurrentPool(),
  );

  // The broken connection is gone, and the pool still works
  await expect(postgres.get('SELECT 1 AS n')).resolves.toEqual({ n: 1 });
});

test('postgres reports errors on a connection that is in use, and stops listening after', async () => {
  const onError = vi.fn();
  await using handle = await createTestPostgres({ onError, max: 1 });
  const { postgres } = handle;
  const pool = postgres.getCurrentPool();
  const error = new Error('connection lost');

  await postgres.withConnection(async (connection) => {
    // An 'error' event without a listener is thrown
    connection.client.emit('error', error);
  });

  expect(onError).toHaveBeenCalledWith(error, pool);

  await postgres.query('SELECT 1');
  await postgres.transaction(() => postgres.query('SELECT 1'));

  // Only the pool is listening when the connection is idle
  const client = await pool.connect();

  expect(client.listenerCount('error')).toEqual(0);

  client.release();
});

test('postgres connectionString option is an alias for url', async () => {
  await using handle = await createTestPostgres();
  const connectionString = handle.postgres.connectionString;
  const postgres = createPostgres({ connectionString, printSql: false });
  const currentDatabase = () =>
    postgres.get<{ name: string }>('SELECT current_database() AS name');

  try {
    expect(postgres.connectionString).toEqual(connectionString);
    expect(await currentDatabase()).toEqual({
      name: new URL(connectionString).pathname.slice(1),
    });

    // It must not win over the connection string given to newPool()
    await postgres.newPool('postgresql://localhost:5432/postgres', async () => {
      expect(await currentDatabase()).toEqual({ name: 'postgres' });
    });
  } finally {
    await postgres.end();
  }
});

test('postgres.newPool inside a transaction does not use the transaction', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;
  const currentDatabase = async () =>
    (await postgres.get<{ name: string }>('SELECT current_database() AS name'))
      .name;

  await postgres.transaction(async () => {
    const tx = postgres.getCurrentTransaction();
    const database = await currentDatabase();

    await postgres.newPool('postgresql://localhost:5432/postgres', async () => {
      expect(postgres.getCurrentTransaction()).toEqual(null);
      expect(await currentDatabase()).toEqual('postgres');

      await postgres.transaction(async () => {
        expect(postgres.getCurrentTransaction()).not.toBe(tx);
        expect(await currentDatabase()).toEqual('postgres');
      });

      // Locks follow the pool as well
      await postgres.advisoryLock('in-new-pool', async () => {
        expect(await currentDatabase()).toEqual('postgres');
      });
    });

    expect(postgres.getCurrentTransaction()).toBe(tx);
    expect(await currentDatabase()).toEqual(database);
  });
});

test('postgres.end lets a running transaction finish', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await postgres.query('CREATE TABLE posts (id int primary key)');

  const started = deferred();
  const endCalled = deferred();

  const transaction = postgres.transaction(async () => {
    const tx = postgres.getCurrentTransaction();
    await postgres.insert('INSERT INTO posts (id) VALUES (1)');
    started.resolve();
    await endCalled.promise;

    // Still the same transaction, like during a graceful shutdown
    expect(postgres.getCurrentTransaction()).toBe(tx);

    await postgres.insert('INSERT INTO posts (id) VALUES (2)');

    expect(await postgres.all('SELECT id FROM posts ORDER BY id')).toEqual([
      { id: 1 },
      { id: 2 },
    ]);

    throw new Error('rollback');
  });

  await started.promise;
  const end = postgres.end();
  endCalled.resolve();

  await expect(transaction).rejects.toThrow('rollback');

  await end;

  expect(await postgres.all('SELECT id FROM posts')).toEqual([]);
});

test('postgres.printSql', async () => {
  const onLogStatement = vi.fn();

  await using handle = await createTestPostgres({
    printSql: true,
    onLogStatement,
  });
  const { postgres } = handle;

  const consoleLog = vi.spyOn(console, 'log');

  await postgres.query(
    'CREATE TABLE posts (id serial primary key, title varchar(255))',
  );

  await postgres.query(sql`SELECT * FROM posts WHERE id = ${1}`);
  await postgres.query('SELECT * FROM posts WHERE id = $1', [2n]);

  expect(onLogStatement).toHaveBeenCalledTimes(3);
  expect(consoleLog).toHaveBeenCalledTimes(3);

  expect(consoleLog.mock.calls[0][0]).toContain('Values: undefined');
  // The values of the statement, and a duration in the unit it says
  expect(consoleLog.mock.calls[1][0]).toMatch(
    /id = \$1\n\nValues: \[ 1 \]\nDuration: \d+\.\d\dms\n$/,
  );
  // JSON.stringify can not print a bigint
  expect(consoleLog.mock.calls[2][0]).toContain('Values: [ 2n ]');
});

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function waitForBlockedAdvisoryLock(
  postgres: ReturnType<typeof createPostgres>,
) {
  // pg_advisory_lock shows up as an ungranted lock while it waits.
  while (
    !(
      await postgres.get<{ blocked: boolean }>(
        sql`SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted) AS blocked`,
      )
    ).blocked
  ) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function mockLockClient(query: (...args: any[]) => Promise<unknown>) {
  const client = { query, release: vi.fn(), on: vi.fn(), off: vi.fn() };
  // Advisory locks connect through a pool of their own
  const connect = vi
    .spyOn(pg.Pool.prototype, 'connect')
    .mockResolvedValue(client as any);
  return { client, connect };
}

test.each(['blocking', 'polling'])(
  'postgres.advisoryLock normalizes queries for pg (%s)',
  async (mode) => {
    const postgres = createPostgres({
      url: 'postgresql://localhost:5432/postgres',
      printSql: false,
    });
    const query = vi.fn(
      async (text: string | pg.QueryConfig, values?: unknown[]) => {
        // Exercise pg's real normalization without opening a database connection.
        new pg.Query(text, values);
        return { rows: [{ pg_try_advisory_lock: true }] };
      },
    );
    const { client, connect } = mockLockClient(query);

    try {
      const callback = vi.fn(() => 'result');
      const result =
        mode === 'blocking'
          ? await postgres.advisoryLock(123, callback)
          : await postgres.advisoryLock(123, { timeout: 100 }, callback);

      expect(result).toEqual('result');
      expect(callback).toHaveBeenCalledOnce();
      expect(query).toHaveBeenNthCalledWith(
        1,
        mode === 'blocking'
          ? 'SELECT pg_advisory_lock($1)'
          : 'SELECT pg_try_advisory_lock($1)',
        [123],
      );
      expect(query).toHaveBeenNthCalledWith(
        2,
        'SELECT pg_advisory_unlock($1)',
        [123],
      );
      expect(client.release).toHaveBeenCalledWith(false);
    } finally {
      connect.mockRestore();
      await postgres.end();
    }
  },
);

test('postgres.advisoryLock - basic functionality with string ID', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  const executionOrder: string[] = [];

  const result = await postgres.advisoryLock('user-update', {}, async () => {
    executionOrder.push('inside-lock');
    return 'locked-result';
  });

  expect(result).toEqual('locked-result');
  expect(executionOrder).toEqual(['inside-lock']);
});

test('postgres.advisoryLock - basic functionality with numeric ID', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  const executionOrder: string[] = [];

  const result = await postgres.advisoryLock(12345, {}, async () => {
    executionOrder.push('inside-lock');
    return 'locked-result';
  });

  expect(result).toEqual('locked-result');
  expect(executionOrder).toEqual(['inside-lock']);
});

test('postgres.advisoryLock - prevents concurrent execution with string IDs', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  const executionOrder: string[] = [];
  const lock1Acquired = deferred();
  const releaseLock1 = deferred();

  const lock1Promise = postgres.advisoryLock(
    'critical-section',
    {},
    async () => {
      executionOrder.push('lock1-start');
      lock1Acquired.resolve();
      await releaseLock1.promise;
      executionOrder.push('lock1-end');
      return 'lock1-result';
    },
  );
  await lock1Acquired.promise;

  // Polls with pg_try_advisory_lock; the timeout only needs to outlast the hold below.
  const lock2Promise = postgres.advisoryLock(
    'critical-section',
    { timeout: 10_000 },
    async () => {
      executionOrder.push('lock2-start');
      executionOrder.push('lock2-end');
      return 'lock2-result';
    },
  );

  // Give lock2 time to retry while lock1 is still held.
  await new Promise((resolve) => setTimeout(resolve, 100));

  expect(executionOrder).toEqual(['lock1-start']);

  releaseLock1.resolve();

  const [result1, result2] = await Promise.all([lock1Promise, lock2Promise]);

  expect(result1).toEqual('lock1-result');
  expect(result2).toEqual('lock2-result');
  expect(executionOrder).toEqual([
    'lock1-start',
    'lock1-end',
    'lock2-start',
    'lock2-end',
  ]);
});

test('postgres.advisoryLock - different lock IDs can run concurrently', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  const lock1Started = deferred();
  const lock2Started = deferred();

  // Each callback waits for the other to start, so this only resolves if
  // both locks are held at the same time.
  const lock1Promise = postgres.advisoryLock('user-update', async () => {
    lock1Started.resolve();
    await lock2Started.promise;
    return 'lock1-result';
  });

  const lock2Promise = postgres.advisoryLock('order-processing', async () => {
    lock2Started.resolve();
    await lock1Started.promise;
    return 'lock2-result';
  });

  const [result1, result2] = await Promise.all([lock1Promise, lock2Promise]);

  expect(result1).toEqual('lock1-result');
  expect(result2).toEqual('lock2-result');
});

test('postgres.advisoryLock - error handling and cleanup', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await expect(
    postgres.advisoryLock('error-test', {}, async () => {
      throw new Error('test error');
    }),
  ).rejects.toThrow('test error');

  // The lock should be released even after an error, so we should be able to acquire it again
  const result = await postgres.advisoryLock('error-test', {}, async () => {
    return 'success-after-error';
  });

  expect(result).toEqual('success-after-error');
});

test('postgres.advisoryLock destroys a connection when unlock fails', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;
  const { client, connect } = mockLockClient(
    vi
      .fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockRejectedValueOnce(new Error('unlock failed')),
  );

  try {
    await expect(
      postgres.advisoryLock(123, async () => 'result'),
    ).resolves.toEqual('result');
    expect(client.release).toHaveBeenCalledWith(true);
  } finally {
    connect.mockRestore();
  }
});

test('postgres.advisoryLock destroys a connection when locking fails', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;
  // The lock query can still be running on the server, and get the lock later
  const { client, connect } = mockLockClient(
    vi.fn().mockRejectedValueOnce(new Error('Query read timeout')),
  );
  const callback = vi.fn();

  try {
    await expect(postgres.advisoryLock(123, callback)).rejects.toThrow(
      'Query read timeout',
    );
    expect(callback).not.toHaveBeenCalled();
    expect(client.release).toHaveBeenCalledWith(true);
  } finally {
    connect.mockRestore();
  }
});

test('postgres.advisoryLock - gives up after the timeout', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  const callback = vi.fn();

  await postgres.advisoryLock('busy', async () => {
    const startedAt = Date.now();

    await expect(
      postgres.advisoryLock(
        'busy',
        // The retry interval is longer than the timeout
        { timeout: 50, retryInterval: 60_000 },
        callback,
      ),
    ).rejects.toThrow(
      /^Advisory lock timeout: failed to acquire lock \d+ within 50ms$/,
    );
    expect(Date.now() - startedAt).toBeLessThan(5000);
  });

  expect(callback).not.toHaveBeenCalled();

  // The connection that gave up does not hold anything
  await expect(
    postgres.advisoryLock('busy', { timeout: 50 }, async () => 'free'),
  ).resolves.toEqual('free');
});

test('postgres.advisoryLock - does not need a connection from the query pool', async () => {
  // The lock used to take the only connection, so the callback waited forever.
  await using handle = await createTestPostgres({ max: 1 });
  const { postgres } = handle;

  const results = await Promise.all(
    [1, 2, 3].map((n) =>
      postgres.advisoryLock('hot-key', async () => {
        const row = await postgres.get<{ n: number }>(
          sql`SELECT ${n}::int AS n`,
        );
        return row.n;
      }),
    ),
  );

  expect(results).toEqual([1, 2, 3]);
});

test('postgres.advisoryLock - survives a lost lock connection', async () => {
  const onError = vi.fn();
  await using handle = await createTestPostgres({ onError });
  const { postgres } = handle;

  const result = await postgres.advisoryLock('lost', async () => {
    const { pid } = await postgres.get<{ pid: number }>(sql`
      SELECT pid FROM pg_locks
      WHERE locktype = 'advisory' AND granted
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
    `);
    await postgres.query('SELECT pg_terminate_backend($1)', [pid]);
    // Without an error listener on the client, this crashes the process
    await vi.waitFor(() => expect(onError).toHaveBeenCalled());
    return 'result';
  });

  expect(result).toEqual('result');
  expect(onError.mock.calls[0][0]).toMatchObject({ code: '57P01' });

  await expect(
    postgres.advisoryLock('lost', async () => 'again'),
  ).resolves.toEqual('again');
});

test('postgres.advisoryLock - invalid lock ID', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await expect(
    postgres.advisoryLock(0, {}, async () => {
      return 'should-not-execute';
    }),
  ).rejects.toThrow(
    'Advisory lock ID must be a positive integer or non-empty string',
  );

  await expect(
    postgres.advisoryLock(-1, {}, async () => {
      return 'should-not-execute';
    }),
  ).rejects.toThrow(
    'Advisory lock ID must be a positive integer or non-empty string',
  );

  await expect(
    postgres.advisoryLock(1.5, {}, async () => {
      return 'should-not-execute';
    }),
  ).rejects.toThrow(
    'Advisory lock ID must be a positive integer or non-empty string',
  );

  await expect(
    postgres.advisoryLock('', {}, async () => {
      return 'should-not-execute';
    }),
  ).rejects.toThrow('Advisory lock ID cannot be an empty string');
});

test('postgres.advisoryLock - works with transactions', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await postgres.query(
    'CREATE TABLE test_table (id serial primary key, value varchar(255))',
  );

  await postgres.transaction(async () => {
    await postgres.advisoryLock('transaction-lock', {}, async () => {
      await postgres.insert(
        sql`INSERT INTO test_table (value) VALUES ('locked-insert')`,
      );
    });
  });

  const result = await postgres.first(
    sql`SELECT * FROM test_table WHERE value = 'locked-insert'`,
  );

  expect(result).toEqual({
    id: 1,
    value: 'locked-insert',
  });
});

test('postgres.advisoryLock - string hash consistency', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  const executionOrder: string[] = [];
  const lock1Acquired = deferred();
  const releaseLock1 = deferred();

  // Same string should produce same lock ID
  const lock1Promise = postgres.advisoryLock('consistent-lock', async () => {
    executionOrder.push('lock1-start');
    lock1Acquired.resolve();
    await releaseLock1.promise;
    executionOrder.push('lock1-end');
    return 'lock1-result';
  });
  await lock1Acquired.promise;

  const lock2Promise = postgres.advisoryLock('consistent-lock', async () => {
    executionOrder.push('lock2-start');
    executionOrder.push('lock2-end');
    return 'lock2-result';
  });

  await waitForBlockedAdvisoryLock(postgres);

  expect(executionOrder).toEqual(['lock1-start']);

  releaseLock1.resolve();

  const [result1, result2] = await Promise.all([lock1Promise, lock2Promise]);

  expect(result1).toEqual('lock1-result');
  expect(result2).toEqual('lock2-result');
  expect(executionOrder).toEqual([
    'lock1-start',
    'lock1-end',
    'lock2-start',
    'lock2-end',
  ]);
});

test('postgres error classification leaves system errors untouched and maps class 23 & metadata', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  // Real Postgres DatabaseError preserves metadata (constraint, table, schema, detail)
  await postgres.query(
    'CREATE TABLE items (id int primary key, code text unique)',
  );
  await postgres.insert("INSERT INTO items (id, code) VALUES (1, 'abc')");

  await expect(
    postgres.insert("INSERT INTO items (id, code) VALUES (2, 'abc')"),
  ).rejects.toMatchObject({
    name: 'UniqueViolationError',
    code: '23505',
    table: 'items',
    constraint: 'items_code_key',
    schema: 'public',
  });

  // Class 23 errors without a specific subclass (e.g. 23P01 exclusion violation) map to IntegrityError
  const exclusionConnection = new Connection(
    {
      query: async () => {
        throw Object.assign(new Error('conflicting key value'), {
          code: '23P01',
        });
      },
    } as any,
    {},
  );

  await expect(exclusionConnection.query('SELECT 1')).rejects.toBeInstanceOf(
    IntegrityError,
  );

  // Already-mapped PostgresError is not double-wrapped
  const existing = new UniqueViolationError('already mapped', {
    code: '23505',
    detail: 'key exists',
  });
  const passthroughConnection = new Connection(
    {
      query: async () => {
        throw existing;
      },
    } as any,
    {},
  );

  await expect(passthroughConnection.query('SELECT 1')).rejects.toBe(existing);

  // Node.js system / network errors with string .code must NOT be wrapped as PostgresError
  const systemErrors = [
    Object.assign(new Error('connect ECONNREFUSED'), {
      code: 'ECONNREFUSED',
      errno: -61,
      syscall: 'connect',
    }),
    Object.assign(new Error('write EPIPE'), {
      code: 'EPIPE',
      errno: -32,
      syscall: 'write',
    }),
    Object.assign(new AggregateError([new Error('connect ECONNREFUSED')]), {
      code: 'ECONNREFUSED',
    }),
    Object.assign(new Error('invalid code'), { code: 'ERR_TLS_CERT' }),
  ];

  for (const sysError of systemErrors) {
    const conn = new Connection(
      {
        query: async () => {
          throw sysError;
        },
      } as any,
      {},
    );

    await expect(conn.query('SELECT 1')).rejects.toBe(sysError);
  }

  // Non-Error thrown values are left untouched
  const nonErrorConn = new Connection(
    {
      query: async () => {
        throw 'plain string';
      },
    } as any,
    {},
  );

  await expect(nonErrorConn.query('SELECT 1')).rejects.toBe('plain string');
});

test('postgres.get throws DoesNotExistError when query returns no rows even if rowCount is non-zero or null', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await postgres.query(
    'CREATE TABLE posts (id serial primary key, title text)',
  );

  // INSERT without RETURNING has rowCount === 1 and rows === []
  await expect(
    postgres.get("INSERT INTO posts (title) VALUES ('no returning')"),
  ).rejects.toThrow('Row matching query not found');

  // Utility statements have rowCount === null and rows === []
  await expect(postgres.get("SET application_name = 'test'")).rejects.toThrow(
    'Row matching query not found',
  );
});

test('postgres destroys poisoned clients after query_timeout or leaked transaction', async () => {
  await using handle = await createTestPostgres({ max: 1, query_timeout: 50 });
  const { postgres } = handle;

  // A client-side query_timeout leaves the query running on the server;
  // destroying the client prevents poisoning subsequent queries on the pool.
  await expect(postgres.query('SELECT pg_sleep(1)')).rejects.toThrow(
    'Query read timeout',
  );
  await expect(postgres.get('SELECT 1 AS n')).resolves.toEqual({ n: 1 });

  // A caller that starts a raw BEGIN in withConnection without committing must
  // not leak that open transaction to the next user of the pool.
  await postgres.withConnection(async (conn) => {
    await conn.query('BEGIN');
    await conn.query('CREATE TEMP TABLE leaked (id int)');
  });

  await expect(
    postgres.get('SELECT pg_current_xact_id_if_assigned() AS xid'),
  ).resolves.toEqual({ xid: null });
});

test('postgres.transaction refuses to commit after a caught query_timeout', async () => {
  await using handle = await createTestPostgres({ max: 1, query_timeout: 50 });
  const { postgres } = handle;

  await postgres.query('CREATE TABLE posts (id int primary key)');

  // Top-level: catching query_timeout must not queue COMMIT behind the timed-out
  // statement; the transaction is aborted and the client is destroyed.
  let tx = null as ReturnType<typeof postgres.getCurrentTransaction>;

  await expect(
    postgres.transaction(async () => {
      tx = postgres.getCurrentTransaction();
      await postgres.insert('INSERT INTO posts (id) VALUES (1)');
      try {
        await postgres.query('SELECT pg_sleep(0.2)');
      } catch {}
    }),
  ).rejects.toSatisfy((error) => {
    expect(error).toBeInstanceOf(TransactionAbortedError);
    expect((error as Error).cause).toMatchObject({
      message: 'Query read timeout',
    });

    return true;
  });
  expect(tx?.isCommitted).toEqual(false);
  expect(tx?.isRolledBack).toEqual(true);
  expect(await postgres.all('SELECT * FROM posts')).toEqual([]);

  // Nested: catching query_timeout inside a nested transaction also aborts
  // instead of releasing the savepoint or committing.
  await expect(
    postgres.transaction(async () => {
      await postgres.insert('INSERT INTO posts (id) VALUES (2)');
      try {
        await postgres.transaction(async () => {
          try {
            await postgres.query('SELECT pg_sleep(0.2)');
          } catch {}
          // Second non-Postgres error must not overwrite the first brokenError
          try {
            await postgres.query('SELECT pg_sleep(0.2)');
          } catch {}
        });
      } catch (error) {
        expect(error).toBeInstanceOf(TransactionAbortedError);
      }
    }),
  ).rejects.toBeInstanceOf(TransactionAbortedError);
  expect(await postgres.all('SELECT * FROM posts')).toEqual([]);
});

test('postgres.transaction destroys the client without queueing ROLLBACK on uncaught query_timeout', async () => {
  await using handle = await createTestPostgres({ max: 1, query_timeout: 50 });
  const { postgres } = handle;

  await postgres.query('CREATE TABLE posts (id int primary key)');

  // Top-level uncaught query_timeout: rejects with the original timeout error
  // (not TransactionCleanupError) without queueing ROLLBACK behind pg_sleep.
  let tx = null as ReturnType<typeof postgres.getCurrentTransaction>;

  await expect(
    postgres.transaction(async () => {
      tx = postgres.getCurrentTransaction();
      await postgres.insert('INSERT INTO posts (id) VALUES (1)');
      await postgres.query('SELECT pg_sleep(0.5)');
    }),
  ).rejects.toThrow('Query read timeout');
  expect(tx?.isRolledBack).toEqual(true);
  expect(await postgres.all('SELECT * FROM posts')).toEqual([]);

  // Nested uncaught query_timeout: skips ROLLBACK TO SAVEPOINT / RELEASE and
  // destroys the broken connection directly.
  await expect(
    postgres.transaction(async () => {
      await postgres.insert('INSERT INTO posts (id) VALUES (2)');
      await postgres.transaction(async () => {
        await postgres.query('SELECT pg_sleep(0.5)');
      });
    }),
  ).rejects.toThrow('Query read timeout');
  expect(await postgres.all('SELECT * FROM posts')).toEqual([]);
});

test('postgres.transaction handles BEGIN failure, COMMIT failure, and aborted nested transaction', async () => {
  await using handle = await createTestPostgres({ max: 1 });
  const { postgres } = handle;

  await postgres.query(
    'CREATE TABLE items (id int primary key, val int unique deferrable initially deferred)',
  );

  // 1. Nested transaction catches a SQL error and returns cleanly -> TransactionAbortedError
  await postgres.transaction(async () => {
    await postgres.insert('INSERT INTO items (id, val) VALUES (1, 10)');

    await expect(
      postgres.transaction(async () => {
        try {
          await postgres.insert('INSERT INTO items (id, val) VALUES (1, 20)');
        } catch {}
      }),
    ).rejects.toSatisfy((error) => {
      expect(error).toBeInstanceOf(TransactionAbortedError);
      expect((error as Error).cause).toBeInstanceOf(UniqueViolationError);

      return true;
    });

    // Outer transaction is still healthy after the aborted nested transaction was rolled back
    await postgres.insert('INSERT INTO items (id, val) VALUES (2, 20)');
  });

  expect(await postgres.all('SELECT id FROM items ORDER BY id')).toEqual([
    { id: 1 },
    { id: 2 },
  ]);

  // 2. Deferred constraint violation on COMMIT -> throws UniqueViolationError directly (no redundant ROLLBACK)
  let deferredTx = null as ReturnType<typeof postgres.getCurrentTransaction>;

  await expect(
    postgres.transaction(async () => {
      deferredTx = postgres.getCurrentTransaction();
      await postgres.insert('INSERT INTO items (id, val) VALUES (3, 10)');
    }),
  ).rejects.toBeInstanceOf(UniqueViolationError);
  expect(deferredTx?.isRolledBack).toEqual(true);
  expect(deferredTx?.isCommitted).toEqual(false);
  expect(await postgres.get('SELECT 1 AS n')).toEqual({ n: 1 });

  // 3. Non-Postgres error on COMMIT -> destroys client and rethrows directly (not TransactionCleanupError)
  const commitDropError = new Error('connection dropped on commit');
  let commitRelease!: ReturnType<typeof vi.spyOn>;

  await expect(
    postgres.transaction(async () => {
      const tx = postgres.getCurrentTransaction()!;
      commitRelease = vi.spyOn(tx.client, 'release');
      const originalQuery = tx.query.bind(tx);
      tx.trace({ step: 'outOfModel', reason: 'query() is mocked' });
      vi.spyOn(tx, 'query').mockImplementation(async (...args) => {
        if (args[0] === 'COMMIT') {
          throw commitDropError;
        }
        return await originalQuery(...args);
      });
    }),
  ).rejects.toBe(commitDropError);
  expect(commitRelease).toHaveBeenCalledWith(true);

  // 4. BEGIN failure -> destroys client and rethrows directly (not TransactionCleanupError)
  const beginError = new Error('begin failed');
  const pool = postgres.getCurrentPool();
  const realConnect = pool.connect.bind(pool);
  const connectSpy = vi
    .spyOn(pool, 'connect')
    .mockImplementationOnce(async () => {
      const client = await realConnect();
      const realQuery = client.query.bind(client);
      vi.spyOn(client, 'query').mockImplementationOnce(async () => {
        throw beginError;
      });
      vi.spyOn(client, 'release');
      // Keep reference to realQuery to avoid unused warnings
      void realQuery;
      return client;
    });

  await expect(postgres.transaction(async () => {})).rejects.toBe(beginError);

  connectSpy.mockRestore();

  expect(await postgres.get('SELECT 1 AS n')).toEqual({ n: 1 });
});

test('postgres.transaction blocks stray queries during COMMIT and escapes unusual savepoint names', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  // Unawaited query whose continuation fires while the transaction is
  // finalizing (waiting for idle before COMMIT) gets TransactionFinishedError
  // instead of racing with COMMIT.
  let strayError!: Promise<unknown>;
  await postgres.transaction(async () => {
    const slow = postgres.query('SELECT pg_sleep(0.05)');
    strayError = slow.then(() => postgres.query('SELECT 1')).catch((e) => e);
  });

  expect(await strayError).toBeInstanceOf(TransactionFinishedError);

  // Savepoint names with special characters are safely escaped
  await postgres.transaction(async () => {
    const tx = postgres.getCurrentTransaction()!;
    await tx.query('SAVEPOINT "sp-special"');
    await tx.rollbackToSavepoint('sp-special');
    await tx.releaseSavepoint('sp-special');
  });
});

test('postgres.advisoryLock supports timeout: 0, validates options, and maps PG errors', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  // timeout: 0 tries once and fails immediately when busy (never blocks)
  await postgres.advisoryLock('try-once', async () => {
    await expect(
      postgres.advisoryLock('try-once', { timeout: 0 }, async () => 'nope'),
    ).rejects.toThrow(
      /Advisory lock timeout: failed to acquire lock \d+ within 0ms/,
    );
  });

  // Invalid lockId (unsafe integer), timeout, retryInterval, and callback
  await expect(
    postgres.advisoryLock(Number.MAX_SAFE_INTEGER + 1, async () => {}),
  ).rejects.toThrow(
    'Advisory lock ID must be a positive integer or non-empty string',
  );
  await expect(
    // @ts-expect-error testing missing callback
    postgres.advisoryLock('x', {}),
  ).rejects.toThrow(TypeError);
  await expect(
    postgres.advisoryLock('x', { timeout: -1 }, async () => {}),
  ).rejects.toThrow(RangeError);
  await expect(
    postgres.advisoryLock('x', { retryInterval: 0 }, async () => {}),
  ).rejects.toThrow(RangeError);

  // Maps Postgres server errors during lock acquisition to PostgresError
  const { connect } = mockLockClient(
    vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('statement timeout'), { code: '57014' }),
      ),
  );
  try {
    await expect(
      postgres.advisoryLock(123, async () => {}),
    ).rejects.toBeInstanceOf(PostgresError);
  } finally {
    connect.mockRestore();
  }
});

test('postgres.end awaits concurrent shutdowns and reports pool end failures', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await postgres.query('SELECT 1');
  const pool = postgres.getCurrentPool();
  const releaseEnd = deferred();
  const realEnd = pool.end.bind(pool);
  vi.spyOn(pool, 'end').mockImplementationOnce(async () => {
    await releaseEnd.promise;
    return await realEnd();
  });

  let secondResolved = false;
  const end1 = postgres.end();
  const end2 = postgres.end().then(() => {
    secondResolved = true;
  });

  await new Promise((resolve) => setTimeout(resolve, 20));

  expect(secondResolved).toEqual(false);

  releaseEnd.resolve();
  await Promise.all([end1, end2]);

  expect(secondResolved).toEqual(true);

  // Error propagation from pool.end()
  const failing = createPostgres({ url: postgres.connectionString });
  await failing.query('SELECT 1');
  const failingPool = failing.getCurrentPool();
  const endErr = new Error('end failed');
  const realFailingEnd = failingPool.end.bind(failingPool);
  vi.spyOn(failingPool, 'end').mockImplementationOnce(async () => {
    await realFailingEnd();
    throw endErr;
  });

  await expect(failing.end()).rejects.toBe(endErr);
});

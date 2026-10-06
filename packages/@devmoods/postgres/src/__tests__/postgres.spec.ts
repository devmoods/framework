import * as pg from 'pg';

import { createTestPostgres } from './utils.js';

import {
  CheckViolationError,
  ConcurrentTransactionQueryError,
  Connection,
  createPostgres,
  DeadlockDetectedError,
  ForeignKeyViolationError,
  IntegrityError,
  NotNullViolationError,
  PostgresError,
  SerializationFailureError,
  TransactionCleanupError,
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

test('postgres onError', async () => {
  const onError = vi.fn();

  await using handle = await createTestPostgres({ onError });
  const { postgres } = handle;

  const pool = postgres.getCurrentPool();
  const error = new Error('test error');
  pool.emit('error', error);

  expect(onError).toHaveBeenCalledWith(error, pool);
});

test('postgres.transaction', async () => {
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

  await expect(insert()).rejects.toThrowError(IntegrityError);
});

test('postgres.transaction', async () => {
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

    await tx!.rollbackToSavepoint(savepoint2);
    expect(tx?.savepoints).toEqual(['sp_1']);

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

    await tx!.releaseSavepoint(savepoint1);
    expect(tx?.savepoints).toEqual([]);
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

  await expect(
    postgres.transaction(async () => {
      tx = postgres.getCurrentTransaction();
      const originalQuery = tx!.query.bind(tx);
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
});

test('postgres.transaction preserves the original error when savepoint rollback fails', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await expect(
    postgres.transaction(async () => {
      const tx = postgres.getCurrentTransaction();
      const originalQuery = tx!.query.bind(tx);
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

test('postgres.transaction rejects concurrent queries with a clear error', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  await expect(
    postgres.transaction(async () => {
      await Promise.all([
        postgres.query('SELECT pg_sleep(0.05)'),
        postgres.query('SELECT 1'),
      ]);
    }),
  ).rejects.toThrow(ConcurrentTransactionQueryError);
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

  await postgres.query(sql`SELECT * FROM posts`);
  expect(onLogStatement).toHaveBeenCalledTimes(2);
  expect(consoleLog).toHaveBeenCalledTimes(2);
});

test.each(['blocking', 'polling', 'final attempt'])(
  'postgres.advisoryLock normalizes queries for pg (%s)',
  async (mode) => {
    const postgres = createPostgres({
      url: 'postgresql://localhost:5432/postgres',
      printSql: false,
    });
    const release = vi.fn();
    const query = vi.fn(
      async (text: string | pg.QueryConfig, values?: unknown[]) => {
        // Exercise pg's real normalization without opening a database connection.
        new pg.Query(text, values);
        return { rows: [{ pg_try_advisory_lock: true }] };
      },
    );
    const connect = vi
      .spyOn(postgres.getCurrentPool(), 'connect')
      .mockResolvedValue({ query, release } as any);
    const clock =
      mode === 'final attempt'
        ? vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValueOnce(100)
        : undefined;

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
      expect(release).toHaveBeenCalledWith(false);
    } finally {
      clock?.mockRestore();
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
  let lock1Started = false;
  let lock2Started = false;

  // Start both locks at the same time
  const lock1Promise = postgres.advisoryLock(
    'critical-section',
    {},
    async () => {
      lock1Started = true;
      executionOrder.push('lock1-start');
      // Simulate some work
      await new Promise((resolve) => setTimeout(resolve, 200));
      executionOrder.push('lock1-end');
      return 'lock1-result';
    },
  );

  const lock2Promise = postgres.advisoryLock(
    'critical-section',
    { timeout: 500 },
    async () => {
      lock2Started = true;
      executionOrder.push('lock2-start');
      await new Promise((resolve) => setTimeout(resolve, 50));
      executionOrder.push('lock2-end');
      return 'lock2-result';
    },
  );

  const [result1, result2] = await Promise.all([lock1Promise, lock2Promise]);

  expect(result1).toEqual('lock1-result');
  expect(result2).toEqual('lock2-result');

  // Both locks should have started, but they should execute sequentially
  expect(lock1Started).toEqual(true);
  expect(lock2Started).toEqual(true);

  // The execution should be sequential, not concurrent
  // One lock should complete before the other starts
  const lock1StartIndex = executionOrder.indexOf('lock1-start');
  const lock1EndIndex = executionOrder.indexOf('lock1-end');
  const lock2StartIndex = executionOrder.indexOf('lock2-start');
  const lock2EndIndex = executionOrder.indexOf('lock2-end');

  // Either lock1 completes before lock2 starts, or lock2 completes before lock1 starts
  const lock1CompletesFirst = lock1EndIndex < lock2StartIndex;
  const lock2CompletesFirst = lock2EndIndex < lock1StartIndex;

  expect(lock1CompletesFirst || lock2CompletesFirst).toEqual(true);
});

test('postgres.advisoryLock - different lock IDs can run concurrently', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  const executionOrder: string[] = [];
  const startTime = Date.now();

  const lock1Promise = postgres.advisoryLock('user-update', async () => {
    executionOrder.push('lock1-start');
    await new Promise((resolve) => setTimeout(resolve, 100));
    executionOrder.push('lock1-end');
    return 'lock1-result';
  });

  const lock2Promise = postgres.advisoryLock('order-processing', async () => {
    executionOrder.push('lock2-start');
    await new Promise((resolve) => setTimeout(resolve, 50));
    executionOrder.push('lock2-end');
    return 'lock2-result';
  });

  const [result1, result2] = await Promise.all([lock1Promise, lock2Promise]);
  const totalTime = Date.now() - startTime;

  expect(result1).toEqual('lock1-result');
  expect(result2).toEqual('lock2-result');

  // Different lock IDs should be able to run concurrently
  // Both should start before either finishes
  expect(executionOrder).toContain('lock1-start');
  expect(executionOrder).toContain('lock2-start');
  expect(executionOrder).toContain('lock1-end');
  expect(executionOrder).toContain('lock2-end');

  // The total time should be close to the longer operation (100ms), not the sum (150ms)
  // This proves they ran concurrently
  expect(totalTime).toBeLessThan(150);
  expect(totalTime).toBeGreaterThan(90);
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
  const pool = postgres.getCurrentPool();
  const release = vi.fn();
  const client = {
    query: vi
      .fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockRejectedValueOnce(new Error('unlock failed')),
    release,
  };
  vi.spyOn(pool, 'connect').mockResolvedValue(client as any);

  await expect(
    postgres.advisoryLock(123, async () => 'result'),
  ).resolves.toEqual('result');
  expect(release).toHaveBeenCalledWith(true);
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

  // Same string should produce same lock ID
  const lock1Promise = postgres.advisoryLock('consistent-lock', async () => {
    executionOrder.push('lock1-start');
    await new Promise((resolve) => setTimeout(resolve, 100));
    executionOrder.push('lock1-end');
    return 'lock1-result';
  });

  const lock2Promise = postgres.advisoryLock(
    'consistent-lock',
    { timeout: 200 },
    async () => {
      executionOrder.push('lock2-start');
      await new Promise((resolve) => setTimeout(resolve, 50));
      executionOrder.push('lock2-end');
      return 'lock2-result';
    },
  );

  const [result1, result2] = await Promise.all([lock1Promise, lock2Promise]);

  expect(result1).toEqual('lock1-result');
  expect(result2).toEqual('lock2-result');

  // Same string should block each other (sequential execution)
  const lock1StartIndex = executionOrder.indexOf('lock1-start');
  const lock1EndIndex = executionOrder.indexOf('lock1-end');
  const lock2StartIndex = executionOrder.indexOf('lock2-start');
  const lock2EndIndex = executionOrder.indexOf('lock2-end');

  // Either lock1 completes before lock2 starts, or lock2 completes before lock1 starts
  const lock1CompletesFirst = lock1EndIndex < lock2StartIndex;
  const lock2CompletesFirst = lock2EndIndex < lock1StartIndex;

  expect(lock1CompletesFirst || lock2CompletesFirst).toEqual(true);
});

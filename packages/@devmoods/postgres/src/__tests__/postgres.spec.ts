import { createTestPostgres } from './utils.js';

import {
  CheckViolationError,
  Connection,
  DeadlockDetectedError,
  ForeignKeyViolationError,
  IntegrityError,
  NotNullViolationError,
  PostgresError,
  SerializationFailureError,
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
  }>(
    'SELECT $1::boolean AS enabled, $2::jsonb AS payload, $3::int[] AS ids',
    [true, { foo: 'bar' }, [1, 2, 3]],
  );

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

  await expect(
    postgres.transaction(async () => {
      await postgres.insert(
        sql`INSERT INTO posts (title) VALUES ('Hello World')`,
      );
      throw new Error('should rollback');
    }),
  ).rejects.toThrow('should rollback');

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
      expect((error as Error).message).toEqual('postgres failure: extra detail');
      expect((error as Error & { cause?: unknown }).cause).toBeInstanceOf(Error);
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

  try {
    await postgres.transaction(async () => {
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
    });
  } catch {}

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
  });

  expect((await postgres.all(sql`SELECT * FROM posts`)).length).toEqual(2);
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

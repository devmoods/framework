# @devmoods/postgres

PostgreSQL utilities for Node.js applications.

It reads its settings, like `POSTGRES_URL`, with `@devmoods/config`. Install
that in your app too: it is a peer dependency, so the app and this package
share one copy. See [Config](https://github.com/devmoods/framework/blob/main/docs/config.md).

## Idle connections

`createPostgres()` takes the options of [pg.Pool](https://node-postgres.com/apis/pool). Two of them have another default here:

- `idleTimeoutMillis` is 180000 (three minutes), not 10 seconds. A visit to a quiet app can then use a connection that is open, and does not wait for a new one. Connections for advisory locks still close after 10 seconds, unless you set this option.
- `allowExitOnIdle` is `true`, so a script that does not call `postgres.end()` can exit while it has idle connections.

**Migration:** after a busy moment, a process can now keep up to `max` connections (default 10) open for three minutes. Check that `max_connections` on the database has room for all your processes. A database that pauses when it has no connections does so later. Set a lower `idleTimeoutMillis` if this is a problem, or if your network drops idle connections sooner:

```ts
const postgres = createPostgres({ idleTimeoutMillis: 10_000 });
```

## Advisory locks

`postgres.advisoryLock()` uses PostgreSQL **session-level advisory locks**.

- it acquires the lock on a **dedicated connection**, from a pool that is only used for locks
- it holds the lock for the duration of the callback
- it releases the lock when the callback completes or throws
- if releasing the lock fails, the connection is closed and PostgreSQL releases the session lock
- pass `{ timeout: 0 }` to try once and fail immediately if the lock is already held

This helper is **not transaction-scoped**.

If `advisoryLock()` is called inside `postgres.transaction(...)`, the advisory lock is still acquired on a separate session and is released when the advisory lock callback finishes, **not** when the surrounding transaction commits or rolls back.

Use `advisoryLock()` to serialize access to a callback across processes or workers. Do not assume it protects the full lifetime of an outer transaction.

Lock connections do not come from the pool that runs your queries. Many callers waiting for the same lock can therefore not take all the connections the callback needs. The lock pool has the same options as the main pool, except for `min` and the default of `idleTimeoutMillis` (see [Idle connections](#idle-connections)), so a process can open up to `max` extra connections while locks are in use.

**Migration:** lock connections used to come from the main pool. Check that `max_connections` on the database has room for the extra ones. `{ timeout: 0 }` used to block indefinitely and now tries once; negative/non-finite `timeout` and non-positive `retryInterval` now throw a `RangeError`.

## A connection of its own

`postgres.connectClient()` opens a connection outside the pools, with the same options. Use it for a session that stays open, like `LISTEN`, so it does not hold a connection your queries need. Give `{ connectionString }` to connect somewhere else, for example straight to the database when queries go through PgBouncer in transaction mode. Errors go to `onError`. Call `client.end()` when done; `postgres.end()` does not close it.

## Transactions

`postgres.transaction()` runs the callback between `BEGIN` and `COMMIT`. A nested call uses a savepoint.

When a query fails, PostgreSQL ignores every query after it in the same transaction, and answers `COMMIT` with a rollback. `postgres.transaction()` throws a `TransactionAbortedError` when that happens, so a caught query error can never look like a successful commit:

```ts
await postgres.transaction(async () => {
  await postgres.query(sql`INSERT INTO orders ${sql.spreadInsert(order)}`);

  // Wrong: the failed insert aborts the whole transaction
  try {
    await postgres.query(sql`INSERT INTO tags ${sql.spreadInsert(tag)}`);
  } catch {}

  // Right: only the nested transaction is rolled back
  try {
    await postgres.transaction(() =>
      postgres.query(sql`INSERT INTO tags ${sql.spreadInsert(tag)}`),
    );
  } catch {}
});
```

**Migration:** `postgres.transaction()` used to resolve in this case, with nothing saved. It now throws (including for nested transactions whose savepoint was aborted). Wrap a query that is allowed to fail in a nested `postgres.transaction()`. Note that savepoints only isolate PostgreSQL server errors; a client-side connection failure (such as `query_timeout` or a dropped socket) breaks the connection and aborts the entire transaction. When a connection is lost or times out mid-transaction and the error is not caught, `postgres.transaction()` now destroys the client and rejects with that error directly instead of sending `ROLLBACK` and wrapping it in `TransactionCleanupError`.

### Queries at the same time

A transaction has one connection. A query that starts while another one runs waits for it, so `Promise.all()` works in a transaction too, and in tests with `isolate.transaction`. The queries run one by one, in the order they started, like when you await each one. When one fails, the others fail too, as PostgreSQL ignores the queries after it.

```ts
await postgres.transaction(async () => {
  const [project, tasks] = await Promise.all([
    postgres.get(sql`SELECT * FROM projects WHERE id = ${id}`),
    postgres.all(sql`SELECT * FROM tasks WHERE project_id = ${id}`),
  ]);
});
```

A nested `postgres.transaction()` can not run at the same time as other queries in the same transaction. Its savepoint would roll back their changes too. These throw a `ConcurrentTransactionQueryError`:

- a nested transaction that starts while other queries run
- a query, or another nested transaction, that starts outside of a nested transaction while it runs

A query that starts after the callback of its transaction has returned throws a `TransactionFinishedError`, also in a nested transaction. Await all queries before the callback returns.

When the callback returns while a nested transaction in it still runs, because it was not awaited, the transaction (or the savepoint, when it is nested itself) is rolled back, and `postgres.transaction()` throws a `ConcurrentTransactionQueryError`. A commit would save what the nested transaction did so far, also when it fails later. Await every nested `postgres.transaction()`.

**Migration:** queries that started at the same time in a transaction used to throw a `ConcurrentTransactionQueryError`. They now wait for each other. A query that starts outside of a nested transaction while it runs now always throws, also when no query runs in the nested transaction at that moment. Before, it ran inside the savepoint. A query that starts after the callback of a nested transaction has returned now throws a `TransactionFinishedError`. After a query failed because of the connection (such as `query_timeout`), the next queries in the transaction throw a `TransactionAbortedError` and are not sent. A transaction whose callback returns while a nested transaction in it still runs is now rolled back. Before, it was committed (or released) with what the nested transaction had done so far.

### After the commit

`postgres.onCommit(hook)` runs `hook` after the current transaction commits, and right away when there is no transaction. Use it for what must only happen when the data is saved: live updates, emails, jobs, cache invalidation.

```ts
await postgres.transaction(async () => {
  await postgres.query(sql`INSERT INTO orders ${sql.spreadInsert(order)}`);
  await postgres.onCommit(() => sendReceiptJob.delay(order.id));
});
```

- a hook added in a nested transaction is dropped if that one is rolled back
- like a query, `onCommit()` throws a `ConcurrentTransactionQueryError` outside of a nested transaction while it runs, and a `TransactionFinishedError` after the callback of its transaction has returned
- the hooks run in order, after the connection is back in the pool
- if a hook throws, the others still run, and `postgres.transaction()` throws a `CommitHookError` after the commit. It is an `AggregateError` with the errors of the hooks. The data is saved, so do not retry the transaction for it. `withTransaction()` in express-extras logs it and sends the response

**Migration:** `onCommit()` used to take a hook outside of a nested transaction while it ran. The hook then went to the nested transaction, and was dropped if that one rolled back. It also took a hook after the callback had returned, until `COMMIT` was done. Both now throw. Call `onCommit()` in the callback, and await nested transactions first.

Tests with `isolate.transaction` roll back, so their hooks never run. Use `isolate.db` for tests that need them.

## The order of rows made in one transaction

`now()` is the time the transaction started, so all rows made in one transaction get the same `created_at DEFAULT now()`. A list ordered by `created_at` then has them in a random order, or in the order of the ids, which is random with uuids. This happens in seeds and in tests with `isolate.transaction`. Use `clock_timestamp()` for a column that orders a list:

```sql
created_at timestamptz NOT NULL DEFAULT clock_timestamp()
```

## SQL templates

`` sql`...` `` parameterizes interpolated values safely.

**Migration:** interpolating `undefined` in `` sql`...` `` now throws a `TypeError`. It used to drop the value silently, which made invalid SQL. Pass `null` for SQL `NULL`, or ` sql`` ` for an empty fragment.

`formatSql()` formats a string or a `SqlStatement`. If parsing fails, it returns
the original SQL text. The first call loads `sql-formatter`.

For repeated queries, `formatSql()` keeps up to 32 SQL texts and their
formatted results in memory. It skips caching if either string exceeds 4096
UTF-16 code units. The cache includes literals written into the SQL and
leaves out bound parameter values. If formatting fails, the next call tries
again.

The migration runner formats SQL for its log by default.
`new Migrator({ verbose: false })` skips that work unless you override `log()`.
With `printSql: true`, query logging also calls `formatSql()` and prints the
values and duration of each query.

## Migrations

A SQL migration has the `up` part first, then a `-- ROLLBACK --` line, then the `down` part. Add a `-- NO TRANSACTION --` line to run it outside a transaction. Both markers must be on a line of their own.

```sql
CREATE TABLE posts (id serial PRIMARY KEY, title text);

-- ROLLBACK --

DROP TABLE posts;
```

`migrate create <name> --typescript` makes a TypeScript migration. `up` and `down` get a `query` function. They can also return the SQL to run. Add `export const useTransaction = false` to run it outside a transaction.

```ts
import { type MigrationQuery } from '@devmoods/postgres';

export async function up(query: MigrationQuery) {
  await query('CREATE TABLE tags (id serial PRIMARY KEY, name text)');
}

export async function down(query: MigrationQuery) {
  await query('DROP TABLE tags');
}
```

Node only strips the type, and still loads `@devmoods/postgres` when it runs this file. So the app must have it in `dependencies`, not only get it through `@devmoods/express-extras`.

**Migration:** the file from `--typescript` used to have `query: any` and unused params, which the lint rules in `@devmoods/oxc` do not allow. Old files still run. To make one pass the lint, use `MigrationQuery` as above, and remove `query` where it is not used.

Migrations run in the order of their versions, and each one stores its version in the `migrations` table. When two branches add migrations, and the one with the higher version is deployed first, the other one comes below the current version. `migrate up` and `migrate down` then throw and name the file. Give it a version above the last one, in the filename, and run `migrate up` again.

`migrate up` and `migrate down` take a lock, so only one process runs migrations at a time. The others wait for it, for example the pods of a rolling deploy, and then find nothing to run. They wait up to 10 minutes, and then throw. Change this with `--lock-timeout <ms>`, or `new Migrator({ lockTimeout })`. `0` throws at once.

**Migration:** a second `migrate up` or `migrate down` that ran at the same time used to throw at once. It now waits for the lock. Pass `--lock-timeout 0` for the old behavior. A migration below the current version that never ran used to be skipped forever. It now throws. If you ran it some other way, store its version, and then the current version again, so that one stays the newest row: `INSERT INTO migrations (version, run_at) VALUES (10, now()), (11, now())`, for version `10` at current version `11`.

`asCli(command, cli)` adds the `migrate` commands to a `Command` from your own `commander`.

**Migration:** this package no longer installs `commander` and `chalk`. Code that imported them through it must add them itself. The types of `asCli()` still name `commander`, so without it, TypeScript needs `skipLibCheck`.

**Migration:** the markers used to match anywhere in the file, also inside a comment or a statement. A marker that shares its line with other text is no longer read. Duplicate versions, version `0` or versions above `2147483647`, multiple `ROLLBACK` markers, and rolling back when the current version's file is missing now throw instead of silently skipping or misreporting.

## Database types

`generateDatabaseTypes()` writes a TypeScript interface for each selected table, with the types `pg` returns for the columns.

It also writes `NewDB`, with a type for a new row in each table. A column with a default, an identity or `NULL` can be left out. Generated columns and `GENERATED ALWAYS AS IDENTITY` are not there, since you can not insert them. Dates also take a string like `'2026-11-30'`, and `bigint` and `numeric` also take a number. Give it to `spreadInsert()` and `spreadUpdate()`, and TypeScript finds a wrong column name or a missing column:

```ts
import { type NewDB } from './types/db.gen.js';

sql`INSERT INTO users ${sql.spreadInsert<NewDB['users']>({ name, email })}`;
sql`UPDATE users SET ${sql.spreadUpdate<NewDB['users']>({ name })} WHERE id = ${id}`;
```

Without the type, they take any object, as before. The columns of `spreadInsert()` are the keys of all the rows, so rows can leave out different optional columns. A key that a row leaves out, or sets to `undefined`, inserts `DEFAULT`. Give `null` to insert `NULL`:

```ts
sql`INSERT INTO users ${sql.spreadInsert<NewDB['users']>([{ name: 'a' }, { name: 'b', email: null }])}`;
// INSERT INTO users ("name", "email") VALUES ($1, DEFAULT), ($2, NULL)
```

**Migration:** `spreadInsert()` inserted `NULL` for a missing or `undefined` key, and threw for a key that was not in the first row. Give `null` where you want `NULL` in a column with a default. In an upsert, `EXCLUDED.col` is the default for a row that leaves `col` out, so `ON CONFLICT ... DO UPDATE SET col = EXCLUDED.col` writes the default over the old value. Update only the columns every row has.

**Migration:** array columns are now arrays (`text[]` was `string`), enums are a union of their values, and `timestamp`, `time` and `char(n)` are no longer `any`. Generate the types again and fix the type errors that show up.

## Testing

`setupTestTemplate()` in the Vitest global setup creates two databases with the migrations:

- a template, which nobody can connect to. `isolate.db` copies it, so each test gets its own database
- a shared database, which is a copy of the template. `isolate.transaction` runs each test in a transaction there, and rolls it back

`setup` from `@devmoods/postgres/vitest/global` does it, and drops the databases at the end. Load the config before it:

```ts
// src/setupTests.global.ts
import './config.js';
export { setup } from '@devmoods/postgres/vitest/global';
```

```ts
import { testIsolation } from '@devmoods/postgres/vitest';

const isolate = testIsolation(postgres);

test(
  'fast, for most tests',
  isolate.transaction(async () => {}),
);
test(
  'when the code needs real commits',
  isolate.db(async () => {}),
);
```

You can use both in the same project. The databases are dropped when the tests are done.

They also work with `test.each()` and `test.for()`, and give the test function the same arguments as Vitest does:

```ts
test.each([
  ['draft', false],
  ['published', true],
])(
  'a %s post is public: %s',
  isolate.transaction(async (status, isPublic) => {}),
);
```

`isolate.db` drops the database after the `onTestFinished` hooks of the test. So a hook can stop something that has its own connection, like a `LISTEN`. The hooks run outside the pool of the test, so a query in a hook does not go to the database of the test.

**Migration:** `isolate.db` used to drop the database before the hooks ran, so a connection that a hook closed was ended with `terminating connection due to administrator command`. The function from `isolate.db(fn)` and `isolate.transaction(fn)` now takes the same arguments as `fn`, so calling it by hand with the test context needs a `fn` that takes it. Call the function from `isolate.db(fn)` inside a test, not in `beforeAll`: it adds an `onTestFinished` hook, and Vitest throws outside a test.

Postgres can not copy a database that something is connected to. `isolate.db` waits up to 3 seconds for it to leave, and then fails with an error that tells what it is.

The test user needs `CREATEDB`, but does not have to be a superuser. A connection that a test leaves open is ended when the database is dropped, if it belongs to the test user. If it belongs to a user whose sessions the test user can not end, the drop fails.

**TimescaleDB:** it works, because its background workers can not connect to the template either. If your migrations create the extension, the test user must be a superuser, so `setupTestTemplate()` can stop the worker that already runs.

**Migration:** `inject('connectionString')` used to be the template, and is now the shared database. A global setup that does not use `setupTestTemplate()` must also provide `templateConnectionString` for `isolate.db`. Settings from `ALTER DATABASE … SET` in a migration are not copied to the shared database.

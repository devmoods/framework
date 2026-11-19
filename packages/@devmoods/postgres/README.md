# @devmoods/postgres

PostgreSQL utilities for Node.js applications.

## Advisory locks

`postgres.advisoryLock()` uses PostgreSQL **session-level advisory locks**.

- it acquires the lock on a **dedicated connection**, from a pool that is only used for locks
- it holds the lock for the duration of the callback
- it releases the lock when the callback completes or throws
- if releasing the lock fails, the connection is closed and PostgreSQL releases the session lock

This helper is **not transaction-scoped**.

If `advisoryLock()` is called inside `postgres.transaction(...)`, the advisory lock is still acquired on a separate session and is released when the advisory lock callback finishes, **not** when the surrounding transaction commits or rolls back.

Use `advisoryLock()` to serialize access to a callback across processes or workers. Do not assume it protects the full lifetime of an outer transaction.

Lock connections do not come from the pool that runs your queries. Many callers waiting for the same lock can therefore not take all the connections the callback needs. The lock pool has the same options as the main pool, so a process can open up to `max` extra connections while locks are in use.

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

## Migrations

A SQL migration has the `up` part first, then a `-- ROLLBACK --` line, then the `down` part. Add a `-- NO TRANSACTION --` line to run it outside a transaction. Both markers must be on a line of their own.

```sql
CREATE TABLE posts (id serial PRIMARY KEY, title text);

-- ROLLBACK --

DROP TABLE posts;
```

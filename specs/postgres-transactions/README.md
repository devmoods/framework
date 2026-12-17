# A model of `postgres.transaction()`

A [Quint](https://quint-lang.org) model of the transactions in
`packages/@devmoods/postgres/src/postgres.ts`: a top-level transaction,
nested transactions with savepoints, the query scopes, `onCommit()` hooks,
and failing queries and connections. The Specs workflow checks it; run it by
hand.

- `transactions.qnt`: the model, and the properties
- `transactions_test.qnt`: runs through known cases, step by step
- `check.sh`: runs the checks

## What is in the model

Each step is one thing that can happen next in the event loop:

- the query at the head of the queue is done: it works, fails on the server
  (a `PostgresError`, or `25P02` in an aborted transaction), or the
  connection fails before or after the server ran it
- the client gets an `'error'` event
- user code in a callback starts a query, calls `onCommit()` or starts a
  nested `postgres.transaction()`, also when it would not await them, and
  also after its callback has returned
- a callback returns or throws
- the code that ends a transaction goes on, like after `waitForIdle()`

The model follows the code: `assertCanQuery()`, `openScope()`,
`replaceScope()`, `closeScope()`, `hasNestedScope()`, `createSavepoint()`,
`rollbackToSavepoint()`, `releaseSavepoint()`, `runFinalQuery()`,
`onCommit()`, `takeCommitHooks()`, and `release()` from `checkout()`. It also
has the Postgres server: the transaction status (`I`, `T`, `E`), the
savepoints, and what each transaction wrote.

What it leaves out:

- The code after a query (like `savepoints.push()` after `SAVEPOINT`) runs in
  the same step as the query. In Node, other code can run between them, but
  no other query can finish, and user code can not change the savepoints.
- The manual savepoint methods, `withConnection()` and advisory locks.
- More than one connection.

The bounds are at the top of `transactions.qnt`: 4 transactions (so up to 3
levels of nesting, or nested ones next to each other), 5 user calls, and 1
fault (a lost connection, a client error, or an internal statement that
fails). TLC then checks about 1.7 million states, in a few minutes.

## Properties

`allInvariants` has all of them:

- `commitHookSoundness`: a hook runs if and only if the top-level transaction
  commits, and every nested transaction around the place it was added in
  resolves.
- `commitHooksOnce`: hooks never run on a rollback, and never twice.
- `poolHygiene`: a client only goes back to the pool to be used again when it
  is not in a transaction (`T` or `E`), had no `'error'` event, and is not
  broken.
- `scopeIsolation`: a user query runs on the server in the savepoint of its
  own transaction, never in a nested one or an outer one.
- `noCommitWhenBroken`: `COMMIT` is never sent when `isBroken` is set.
- `savepointStackInSync`: `commitHooks.length === savepoints.length + 1`.
- `savepointsMatchServer`: the savepoints the code knows of are the ones on
  the server.
- `abortErrorTracksServer`: `abortError` is set when the transaction is
  aborted on the server.
- `dataAtomicity`: what a nested transaction wrote is only saved when it, and
  every nested transaction around it, resolved. After a commit, all of that
  is saved.

## Run it

```sh
specs/postgres-transactions/check.sh
```

It uses Quint from npm, with `npx`. Quint downloads its simulator the first
time. The steps:

- `typecheck`
- `test`: the runs in `transactions_test.qnt`
- `simulate`: random runs, `SAMPLES` of them (100000 by default). It uses
  `simulationInit` and `simulationStep`, which give more user calls and fewer
  faults. With `init` and `step`, most random runs end early.
- `verify`: every state that can be reached, with TLC. It needs Java 17 or
  newer. Quint downloads Apalache, which has TLC, the first time.

Run one or more of them with `check.sh test simulate`.

When you change the transaction code in `postgres.ts`, change the model the
same way, and add a run to `transactions_test.qnt` for a new case.

## What it found

The model found these in the code, and they are fixed:

- `onCommit()` did not check the query scope. Called outside of a nested
  transaction while that one ran, the hook went into the list of the nested
  one, and was dropped when that one rolled back, while the outer one
  committed. After the callback of a nested transaction had returned, a hook
  could still be added. `onCommit()` now has the same checks as a query.
- When a callback returned while a nested transaction in it still ran (not
  awaited), `RELEASE SAVEPOINT` or `COMMIT` saved what that one had done so
  far, and ran its hooks, also when it failed later. The savepoint or
  transaction is now rolled back, and `postgres.transaction()` throws a
  `ConcurrentTransactionQueryError`. Before, `commitHooks` and `savepoints`
  could also get out of sync after such a `COMMIT`.

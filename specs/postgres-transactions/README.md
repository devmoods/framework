# A model of `postgres.transaction()`

A [Quint](https://quint-lang.org) model of the transactions in
`packages/@devmoods/postgres/src/postgres.ts`: a top-level transaction,
nested transactions with savepoints, the query scopes, `onCommit()` hooks,
and failing queries and connections. The Specs workflow checks it; run it by
hand.

- `transactions.qnt`: the model, and the properties
- `transactions_test.qnt`: runs through known cases, step by step
- `traces.qnt` and `check-traces.ts`: check runs of the real code against
  the model, see [Traces of the code](#traces-of-the-code)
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
- a callback returns or throws, also just after the last query of a nested
  transaction that it did not await (`callbackReturnsInGap`)
- the code that ends a transaction goes on, like after `waitForIdle()`
- the top-level transaction ends after its last query (`topFinishes`): the
  `catch` and `finally` of `postgres.transaction()`. A nested transaction
  that it did not await can run before that.

The model follows the code: `assertCanQuery()`, `openScope()`,
`replaceScope()`, `closeScope()`, `hasNestedScope()`, `createSavepoint()`,
`rollbackToSavepoint()`, `releaseSavepoint()`, `runFinalQuery()`,
`onCommit()`, `takeCommitHooks()`, and `release()` from `checkout()`. It also
has the Postgres server: the transaction status (`I`, `T`, `E`), the
savepoints, and what each transaction wrote.

What it leaves out:

- The code after a query (like `savepoints.push()` after `SAVEPOINT`) runs in
  the same step as the query. The code does this bookkeeping in the same
  tick as the result, before other code can run (`onDone` in `queryAs()`).
  What `postgres.transaction()` does after that, like closing a scope, can
  wait for other code, but user code is refused until then.
- The manual savepoint methods, `withConnection()` and advisory locks.
- More than one connection.

The bounds are in the module `bounded` at the end of `transactions.qnt`: 4 transactions (so up to 3
levels of nesting, or nested ones next to each other), 5 user calls, and 1
fault (a lost connection, a client error, or an internal statement that
fails). TLC then checks about 2.3 million states, in a few minutes.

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

## Traces of the code

The model checks a model, not the code. The trace check closes some of that
gap: it runs the tests of the packages that use `postgres.transaction()`,
and checks that each transaction in them is a run of the model.

```sh
specs/postgres-transactions/check.sh traces
```

CI runs it on each push, with `specs/check-traces.sh`, which runs the tests
once for all the trace checks. It needs Postgres, Redis and the packages built,
like the tests. It runs the tests of `@devmoods/postgres`, `fate`,
`sync-engine` and `postgres-admin`, and the test files of `express-extras`
that use Postgres, and checks the transactions of each package on their own. How it works:

1. `postgres.ts` publishes each step of a transaction on the
   `devmoods:postgres:transaction` diagnostics channel
   (`transactionTraceChannel`), with the state of the code before the step
   (after it for `end`, which comes after `release()`). It only does that
   while the channel has a subscriber.
2. With `POSTGRES_TRACE_DIR` set, the tests write the steps to NDJSON files
   there (`src/__tests__/traceCollector.ts` in each of these packages). The
   channel is found by its name, so the tests of the other packages see the
   steps of the `@devmoods/postgres` they import from `dist/`.
3. `check-traces.ts` turns each transaction into a `run` of the steps in
   `traces.qnt`, and runs them with `quint test`. Each step must be one the
   model can take. Before each step, the state of the model must be the state
   of the code (`agrees()` in `traces.qnt`), and every property must hold.
   The bounds are higher than for the model checker. Transactions with the
   same steps are checked once, and the runs are split over some `quint test`
   processes that run at the same time.

When a transaction does not follow the model, it prints the test, the step,
the steps before it, and the state of the code and of the model before it.
Then find out if the code or the model is wrong, like for a failed check of
the model.

What it can not check:

- When the connection fails, the code does not know if the server ran the
  query. The trace check takes that it did not.
- The code closes the query scope of a nested transaction some ticks after
  its last query, and other code can run first. The model closes it in the
  same step. So the code may have more open scopes than the model, not
  fewer. In that time, it refuses more queries, and a callback that returns
  sees a nested transaction that still runs and rolls back. The model has a
  step for that (`callbackReturnsInGap`), and the trace check takes it when
  the code has the extra scope. So it does not find a scope that the code
  closes too late.
- A test that mocks `query()`, or uses the manual savepoint methods, is not in
  the model. The code adds an `outOfModel` step for the manual savepoint
  methods, and such tests call `tx.trace({ step: 'outOfModel', ... })`. The
  check skips these transactions, and says how many.
- A transaction with more than 250 steps is skipped: Quint is slow on long
  runs, about 13 s of CPU time for 570 steps. Now these are a few around
  property tests in fate (`testIsolation().transaction`), and one in
  sync-engine that pushes a long outbox.
- The transactions in the tests of the examples are not checked.

The simulation in `src/__tests__/transaction.simulation.spec.ts` in postgres
gives the check many runs with orders and faults the other tests do not
have: 100 of them when `POSTGRES_TRACE_DIR` is set, as the check takes long
for many.

`fixtures/commit-when-broken.ndjson` is the trace of a test when
`postgres.transaction()` sent `COMMIT` on a broken connection. The check must
fail on it (`--expect-failure`), so a check that passes everything is found.

When you change the transaction code in `postgres.ts`, change the model the
same way, and add a run to `transactions_test.qnt` for a new case.

## What it found

The trace check, with the runs of the simulation, found these:

- `pendingQueries` went down in a `.finally()` some ticks after the query
  was done, and other code could run first and see the query as still
  running. The model takes them as one step. It now goes down in the same
  tick as the result, in `runQuery()`.
- The model ended the top-level transaction in the same step as its
  `ROLLBACK` or `COMMIT`. In the code, a nested transaction that it did not
  await can run before that: when the callback throws while the nested one
  creates its savepoint. The code did no harm there, so the model now has a
  step of its own for it (`topFinishes`).
- When a callback returned just after the last query of a nested transaction
  that it did not await, the code still saw that one as running and rolled
  back. The model took it as done. The code did no harm there, so the model
  now has a step of its own for it (`callbackReturnsInGap`).

The trace check found this, and it is fixed:

- The bookkeeping after `SAVEPOINT`, `ROLLBACK TO SAVEPOINT` and `RELEASE
  SAVEPOINT` ran some ticks after the result, and other code of the
  transaction could run first. When a nested transaction ended while one it
  did not await created its savepoint, it saw a list of savepoints without
  the new one. That did no harm there, as `ROLLBACK TO SAVEPOINT` removed it
  later, but the model took them as one step. The bookkeeping now runs in the
  same tick as the result.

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

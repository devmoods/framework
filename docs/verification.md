# Verification

Beyond the normal unit and integration tests, some parts of the framework are
checked in more ways:

1. Models: [Quint](https://quint-lang.org) models of code with state and
   concurrency, in `specs/`. They are checked for every order of steps and
   faults within small bounds.
2. Traces: the steps of `postgres.transaction()`, the job backends, the
   Pub/Sub sessions and the start and shutdown of the app in the tests are
   checked against their models.
3. SMT proofs: [Z3](https://github.com/Z3Prover/z3) proofs, in
   `specs/smt`, of how the CSRF check and `trustProxy` decide, and of the
   Redis Lua scripts of the rate limiter and the token storage. They hold for
   all inputs, not only for small bounds.
4. Property tests: [fast-check](https://fast-check.dev) runs the real code
   with random inputs, and compares it with a simple version that is easy to
   trust. The simulations run sync clients, transactions, job workers and
   auth calls at once, often on a bad network, in an order the test picks.
5. Type tests: `expectTypeOf` and `@ts-expect-error` check what the public
   types allow and refuse.
6. Lint rules: our own rules in `@devmoods/oxc` report code that breaks a rule
   of the framework.

A model checks a model, not the code. So when you change code that has a
model, change the model the same way (see [Change a model](#change-a-model)).
For `postgres.transaction()`, the job backends, the Pub/Sub sessions and the
app resources, the trace checks find code that does not do what the model
does.

## What is checked

### Models

Each model has a README with what it has in it, what it leaves out, the
bounds, and what it found.

| Code                                                                                   | Model                                                         | Properties, in short                                                                                                                             |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `postgres.transaction()` in `packages/@devmoods/postgres/src/postgres.ts`              | [specs/postgres-transactions](../specs/postgres-transactions) | `onCommit()` hooks run once, and only on commit; savepoints match the server; a client goes back clean                                           |
| `PostgresJobBackend` and `RedisJobBackend` in `packages/@devmoods/express-extras/src`  | [specs/jobs](../specs/jobs)                                   | no lost jobs; lease fencing; one job per key; no missed wakeups; every job ends (liveness)                                                       |
| `PostgresListenSession` and `RedisSubscribeSession` in `channels.ts` in express-extras | [specs/lifecycle](../specs/lifecycle)                         | one open session; no leaked connections; the server listens to what subscribers have; a lost one is told                                         |
| `start()` and the signal handler in `listen.ts` in express-extras, with the resources  | [specs/lifecycle](../specs/lifecycle)                         | resources start in order and stop last first, one at a time; a failed start stops the ones that started; a signal when the app listens stops all |
| `writeChunk()` in `streams.ts` in express-extras                                       | [specs/lifecycle](../specs/lifecycle)                         | the queue stays within `maxQueue`; no write to a stream that is done; in order; `'close'` leaves nothing behind                                  |
| `createSharedLiveBus()` in `@devmoods/fate`                                            | [specs/lifecycle](../specs/lifecycle)                         | one subscription, never leaked; it subscribes again until a shutdown; a shutdown or `stop()` closes it; `flush()` waits for the events before it |
| The sync protocol in `server.ts` and `client.ts` of `@devmoods/sync-engine`            | [specs/sync-engine](../specs/sync-engine)                     | clients converge on the server's rows; no flicker; a device's edits arrive in order; deletes win; retries change nothing; every edit arrives     |

### Traces

`specs/postgres-transactions/check.sh traces` runs the tests of
`@devmoods/postgres`, and of the packages that use `postgres.transaction()`
(`fate`, `sync-engine`, `postgres-admin` and `express-extras`), with each step
of every `postgres.transaction()` written to a file. Each
transaction must then be a run of the model, with the same state as the code
before each step. See
[Traces of the code](../specs/postgres-transactions/README.md#traces-of-the-code).

`specs/lifecycle/check.sh traces` does the same for the Pub/Sub sessions: it
runs the express-extras tests that make a backend, and each
`PostgresEventStreamBackend` and `RedisEventStreamBackend` in them must be a
run of the model in
`pubsub.qnt`. It also runs the tests that make an app, and the steps of
`start()` and the shutdown of each app must be a run of `resources.qnt`. See
[Traces of the code](../specs/lifecycle/README.md#traces-of-the-code) and
[Traces of the resources](../specs/lifecycle/README.md#traces-of-the-resources).

`specs/jobs/check.sh traces` runs the express-extras tests that make a job
backend, and each `PostgresJobBackend` and `RedisJobBackend` in each test, with
its workers, must be a run of `postgres_jobs.qnt` or `redis_jobs.qnt`. The code
only knows what its statements and commands returned, so the check is on that:
whether `enqueue()` added the job, which jobs a claim took, and whether a
heartbeat or the end of a run held the lease, and on the state of the workers.
With the times in the trace, it also checks that a claim only takes a job
whose lease has ended. See
[Traces of the code](../specs/jobs/README.md#traces-of-the-code).

CI runs all three on each push, with `specs/check-traces.sh`. It runs the
tests once for all of them (`specs/lib/record-traces.sh`). Each
`check.sh traces` also works alone, and then runs only the tests it needs.

All use `specs/lib/traces.ts`, which writes the runs and runs `quint test`.
It checks traces with the same steps once, and runs some `quint test`
processes at the same time.

### SMT proofs

[specs/smt](../specs/smt) has Z3 models of `checkRequest()` in `csrf.ts`
(both strategies, with `req.protocol` and `req.host`), of `resolveClientIp()`,
`resolveProtocol()`, `resolveHost()` and the subnet checks in
`http/trustProxy.ts`, and of `consumeScript` in `rate-limit.ts` and
`COMPARE_AND_SWAP_SCRIPT` in `auth/tokenStorage.ts`. Some properties, in
short: the HMAC input of a CSRF token is injective; `fetch-metadata` refuses
cross-site requests unless `Origin` is trusted; from a peer that is not
trusted, `X-Forwarded-*` change nothing; `req.ip` is the rightmost address
that is not trusted; at most `max` requests get through in a window.

A conformance check runs the real code from `dist/`, and the Lua scripts in
Redis, with the same inputs as the models, and they must agree. See the
README for what it proves, what it found, and what it leaves out.

### Property tests

| Test                                                                         | What it checks                                                                                                                                                                |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/@devmoods/express-extras/src/http/__tests__/trie.property.spec.ts` | `TrieRouter` finds the same route and params as a simple matcher that tries each route in turn, and does not hang on long paths                                               |
| `packages/@devmoods/express-extras/src/auth/__tests__/next.spec.ts`          | `getSafeNext()` always gives a path on this site, with no spaces, quotes, `<` or `>`, and gives the same path when it is called again                                         |
| `packages/@devmoods/postgres/src/__tests__/sql.property.spec.ts`             | values in a `sql` template only go in as parameters; after `append()`, the text and values are the same as for a new statement; `joinStatements()` does not change its inputs |
| `packages/@devmoods/fate/src/__tests__/source.property.spec.ts`              | keyset pages, forward and back, give the same rows as one `ORDER BY`, also with ties; every query has the scope of its table. Needs Postgres.                                 |

### Simulation

A simulation runs the real code, in an order that `fc.scheduler()` picks from
one seed, while the network fails. Each request or query is a task for the
scheduler, and so is each answer or notification. Only one runs at a time:
the helpers wait for its answer before they let the next task go, so the
server sees the tasks in the order the scheduler picks, and a seed gives the
same run each time. All but the auth simulation need Postgres.

| Test                                                                              | What it runs, and what it checks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/@devmoods/sync-engine/src/__tests__/simulation.spec.ts`                 | Four sync clients against a real server: two devices, and a third with the app open in two tabs. The network refuses requests, answers 503, 413 or 403, loses the answer after the server did the work, or sends a request twice. Every client ends synced, with the rows of the server, and no insert or delete the server took is lost.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `packages/@devmoods/postgres/src/__tests__/transaction.simulation.spec.ts`        | A few `postgres.transaction()` at once, with nested ones, failing queries, queries that are not awaited and `onCommit()` hooks. Queries time out, or lose the answer after Postgres ran them. Postgres has the rows of exactly the transactions that say they committed, their hooks ran once, nothing is sent after a query failed on the way, and no session is left in a transaction.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `packages/@devmoods/express-extras/src/__tests__/postgresJobs.simulation.spec.ts` | `PostgresJobBackend` with one to three workers that run jobs at the same time, on a fake clock that `now()` in Postgres reads too. Claims, ends of jobs and other queries time out or lose the answer, and wakeups are lost. Every job that was added runs to the end or fails after its retries, no job runs before it is due, and a job not added, as its key was taken, never runs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `packages/@devmoods/express-extras/src/auth/__tests__/auth.simulation.spec.ts`    | Sessions: two users start sessions, call `/auth/me`, refresh and log out, also with forged tokens, while `endSession()` and `endSessions()` run, also with `except`. A token works unless its session was there before an `endSessions()` that ended before the call started and did not keep it, or it was ended or logged out, and it is only refused when one of those might have ended it. In the end, `listSessions()` has the sessions that work, and no others. A forged token never works. OTP and temporary tokens: many `verifyOtp()` or `verifyTemporaryToken()` at once, with right and wrong codes, users and purposes, and tampered tokens, give the same answers and stored state as some order of the same calls one at a time. So a code is used at most once, every wrong try is counted, and the compare-and-swap loop of `verifyOtp()` ends: N calls at once read the challenge at most N² times. |

The helpers are in `simulation.ts` and `jobsSimulation.ts` next to the tests.
With fake timers, the clock moves only in a step of the test. The trace checks
check the runs of the transaction and job simulations against the models too
(see [Traces](#traces)), with fewer runs.

The auth simulation has no network faults. It uses a `MemoryTokenStorage`
where each read and write is a task for the scheduler, and so is the start of
each call, so it needs no Redis.

### Type tests

`*.spec-d.ts` files, and `*.test-d.ts` in express-extras. Vitest checks them
with `tsc` in the normal test run.

- `express-extras/src/__tests__/router.test-d.ts`: route params from the path,
  and what `use()` takes
- `postgres/src/__tests__/sql.spec-d.ts`: the columns `spreadInsert()` and
  `spreadUpdate()` take
- `sync-engine/src/__tests__/client.spec-d.ts` and `server.spec-d.ts`: entity
  types, and the context from `authorize`
- `fate/src/__tests__/source.spec-d.ts`: a table must have a `scope`

### Lint rules

See [`@devmoods/oxc`](../packages/@devmoods/oxc/README.md#our-own-rules):

- `devmoods/sql-raw-literal`: `sql.raw()` only takes string literals
- `devmoods/no-config-at-import`: no reads of `config` when a module is
  imported. On for `packages/*/src` in this repo, see `oxlint.config.ts`.

## Run the checks

The property tests, type tests and lint rules run in CI on each push, as part
of `pnpm run test` and `pnpm run lint`. So do the trace checks, at the same
time as the tests, in a job of their own. To run one of them:

```sh
pnpm --dir packages/@devmoods/express-extras run test --run src/http/__tests__/trie.property.spec.ts
pnpm --dir packages/@devmoods/postgres run test --run --typecheck.only
```

The models take some minutes, so CI does not check them on push. Run the
`check.sh` of the model, or `pnpm run specs` for all of them:

```sh
specs/jobs/check.sh
specs/jobs/check.sh typecheck test simulate
pnpm run specs
```

`pnpm run specs:traces` builds the packages and runs the trace checks and the
SMT conformance check, like CI. It needs Postgres and Redis.

It uses Quint from npm, with `npx`. `verify` and `liveness` run TLC, which
needs Java 17 or newer. For a PR that changes a model, or the code it models,
run the Specs workflow by hand (`workflow_dispatch`) on the branch too.

The SMT proofs take some seconds, and CI runs them on each push:

```sh
specs/smt/check.sh
specs/smt/check.sh conformance
```

## When a check fails

A property test prints the seed and path of the input that failed, and the
smallest such input it found:

```
Property failed after 5 tests
{ seed: -583155418, path: "4:1:0:0", endOnFailure: true }
Counterexample: [10]
```

To run that input again, give the object to `fc.assert()`, next to
`numRuns`. Do not commit it. In a simulation, the counterexample also lists
the tasks in the order they ran (`schedulerFor()`), and the same seed and
path give the same run.

A random run of a model (`simulate`) prints the seed:

```
Use --seed=0xc780e10917165ad8 --backend=rust to reproduce.
```

Run the `quint run` line from `check.sh` for the model that failed, from the
folder of the model (`check.sh` does `cd` there first), with that seed,
`--max-samples=1`, and `--verbosity=3` to see each step. For the Pub/Sub
model:

```sh
cd specs/lifecycle
npx --yes @informalsystems/quint@0.35.0 run pubsub.qnt \
  --init=simulationInit --invariant=allInvariants --max-steps=40 \
  --backend=rust --max-samples=1 --verbosity=3 --seed=0xc780e10917165ad8
```

`verify` prints the steps itself. Add the case to the `*_test.qnt` file of
the model, so it stays checked.

When the trace check fails, it prints the test, the step that failed, the
steps before it, and the state of the code and of the model before it.

Then find out where the fault is: in the code, or in the model. The model is
wrong when it does something the code can not do, or misses something the
code does.

## Change a model

When you change code that has a model:

1. Change the model the same way: one step in the model is one thing that can
   happen next in the event loop, or one statement or command on the server.
2. Add a run to the `*_test.qnt` file for a new case.
3. Run `check.sh`, and the Specs workflow on the branch. Run
   `check.sh traces` too, and change the `*_traces.qnt` file of the model, and
   the steps in `postgres.ts`, `postgres-jobs.ts`, `redis-jobs.ts`,
   `channels.ts` or `listen.ts`, when a step changes.
4. When the model found a bug, fix it in the code with a test, and add it to
   "What it found" in the README of the model.

For the SMT models in `specs/smt`, change the model function the same way,
and run `specs/smt/check.sh prove conformance`.

A new model goes in its own folder in `specs/`, with a `check.sh` and a README
like the others. Add the folder to the `matrix` in
`.github/workflows/specs.yml`.

## What is not checked

The models leave out how long things take, and a model is only as right as
its match with the code. The trace checks only check the runs in the tests of
their package. For the job backends, a test that changes jobs by hand, or
whose fakes do what the model does not, is left out, and so are workers with
more than one queue (Redis) and jobs with more than one key or retry count:
see [What the trace check leaves out](../specs/jobs/README.md#what-the-trace-check-leaves-out).
The models of the stream backpressure, of `createSharedLiveBus()` and of
the sync protocol have no trace check; the sync protocol has the simulation
above, which runs the code. `withResources()` and auth have no model. The
races in auth have the simulation above; the others only have normal tests.
`RedisJobBackend` has no simulation yet. The auth simulation leaves out
`RedisTokenStorage` (the normal tests run the same races on it), tokens that
expire, and the refresh of a token near its end in the middleware.

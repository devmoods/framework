# Verification

Beyond the normal unit and integration tests, some parts of the framework are
checked in more ways:

1. Models: [Quint](https://quint-lang.org) models of code with state and
   concurrency, in `specs/`. They are checked for every order of steps and
   faults within small bounds.
2. Traces: the steps of `postgres.transaction()`, the job backends, the
   Pub/Sub sessions and the start and shutdown of the app in the tests are
   checked against their models.
3. Property tests: [fast-check](https://fast-check.dev) runs the real code
   with random inputs, and compares it with a simple version that is easy to
   trust. Two of them, the simulations, run sync clients on a bad network and
   auth calls at once, in an order the test picks.
4. Type tests: `expectTypeOf` and `@ts-expect-error` check what the public
   types allow and refuse.
5. Lint rules: our own rules in `@devmoods/oxc` report code that breaks a rule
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

### Traces

`specs/postgres-transactions/check.sh traces` runs the postgres tests, with
each step of every `postgres.transaction()` written to a file. Each
transaction must then be a run of the model, with the same state as the code
before each step. CI runs it on each push. See
[Traces of the code](../specs/postgres-transactions/README.md#traces-of-the-code).

`specs/lifecycle/check.sh traces` does the same for the Pub/Sub sessions: it
runs the express-extras tests that make a backend, and each
`PostgresEventStreamBackend` and `RedisEventStreamBackend` in them must be a
run of the model in
`pubsub.qnt`. It also runs the tests that make an app, and the steps of
`start()` and the shutdown of each app must be a run of `resources.qnt`. CI
runs it on each push too. See
[Traces of the code](../specs/lifecycle/README.md#traces-of-the-code) and
[Traces of the resources](../specs/lifecycle/README.md#traces-of-the-resources).

`specs/jobs/check.sh traces` runs the express-extras tests that make a job
backend, and each `PostgresJobBackend` and `RedisJobBackend` in each test, with
its workers, must be a run of `postgres_jobs.qnt` or `redis_jobs.qnt`. The code
only knows what its statements and commands returned, so the check is on that:
whether `enqueue()` added the job, which jobs a claim took, and whether a
heartbeat or the end of a run held the lease, and on the state of the workers.
With the times in the trace, it also checks that a claim only takes a job
whose lease has ended.
CI runs it on each push too. See
[Traces of the code](../specs/jobs/README.md#traces-of-the-code).

All use `specs/lib/traces.ts`, which writes the runs and runs `quint test`.

### Property tests

| Test                                                                         | What it checks                                                                                                                                                                |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/@devmoods/express-extras/src/http/__tests__/trie.property.spec.ts` | `TrieRouter` finds the same route and params as a simple matcher that tries each route in turn, and does not hang on long paths                                               |
| `packages/@devmoods/postgres/src/__tests__/sql.property.spec.ts`             | values in a `sql` template only go in as parameters; after `append()`, the text and values are the same as for a new statement; `joinStatements()` does not change its inputs |
| `packages/@devmoods/fate/src/__tests__/source.property.spec.ts`              | keyset pages, forward and back, give the same rows as one `ORDER BY`, also with ties; every query has the scope of its table. Needs Postgres.                                 |

### Simulation

`packages/@devmoods/sync-engine/src/__tests__/simulation.spec.ts` runs four
sync clients against a real server: two devices, and a third device with the
app open in two tabs. They edit one space and sync, in an order that
`fc.scheduler()` picks. Each request is a task for the scheduler, and so is
each answer, each storage event between the tabs, and (in half of the runs)
each read and write of the store. The network refuses requests, answers 503
or 413, loses the answer after the server did the work, or sends a request
twice. Scheduled syncs and retries run with fake timers. After the network is
quiet again, every client must be synced, have the same rows as the server,
and have lost no insert or delete the server took. Needs Postgres.

The server handles one request at a time, so a seed gives the same run each
time. The helpers are in `simulation.ts` next to it.

`packages/@devmoods/express-extras/src/auth/__tests__/auth.property.spec.ts`
does the same for the races in auth, with a `MemoryTokenStorage` where each
read and write is a task for the scheduler, and so is the start of each call.
No Redis is needed.

- Sessions: two users start sessions, call `/auth/me`, refresh and log out
  with their tokens, and with forged ones, while `endSessions()` runs. A token
  works unless its session was there before an `endSessions()` that ended
  before the call started, or it was logged out. And it is only refused when
  one of those might have ended it. A forged token never works.
- OTP and temporary tokens: many `verifyOtp()` or `verifyTemporaryToken()`
  at once, with right and wrong codes, users and purposes, and tampered
  tokens. The answers and what is stored after must be the same as for some
  order of the same calls one at a time. So a code is used at most once, and
  every wrong try is counted. The compare-and-swap loop of `verifyOtp()` must
  also end: it reads the challenge at most once per call for each call.

jose signs with WebCrypto, which answers from a thread. The test runs those
calls one at a time, so they answer in the same order and a seed gives the
same run.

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
of `pnpm run test` and `pnpm run lint`. So do the trace checks, after the
tests. To run one of them:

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

`pnpm run specs:traces` builds the packages and runs the trace checks, like
CI. It needs Postgres and Redis.

It uses Quint from npm, with `npx`. `verify` and `liveness` run TLC, which
needs Java 17 or newer. For a PR that changes a model, or the code it models,
run the Specs workflow by hand (`workflow_dispatch`) on the branch too.

## When a check fails

A property test prints the seed and path of the input that failed, and the
smallest such input it found:

```
Property failed after 5 tests
{ seed: -583155418, path: "4:1:0:0", endOnFailure: true }
Counterexample: [10]
```

To run that input again, give the object to `fc.assert()`, next to
`numRuns`. Do not commit it.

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
The stream backpressure in `streams.ts`,
`createSharedLiveBus()` in `@devmoods/fate`, `withResources()`, the sync
protocol of `@devmoods/sync-engine`, and auth have no model. The sync protocol
and the races in auth have the simulations above; the others only have normal
tests. The auth simulation leaves out `RedisTokenStorage` (the normal tests
run the same races on it), tokens that expire, and the refresh of a token
near its end in the middleware.

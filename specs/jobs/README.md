# A model of the Postgres and Redis job backends

[Quint](https://quint-lang.org) models of `PostgresJobBackend` and
`RedisJobBackend` in `packages/@devmoods/express-extras/src/postgres-jobs.ts`
and `redis-jobs.ts`: what is stored, the workers and their loop, leases and
heartbeats, keys, retries, and the wakeups over `LISTEN` and `SUBSCRIBE`. The
Specs workflow checks them; run it by hand. CI checks the runs of the code in
the tests against them on each push: see
[Traces of the code](#traces-of-the-code).

- `common.qnt`: the bounds, the worker, and what the two loops share
- `postgres_jobs.qnt`: the Postgres backend, and its properties
- `redis_jobs.qnt`: the Redis backend, and its properties
- `postgres_jobs_test.qnt`, `redis_jobs_test.qnt`: runs through known cases,
  step by step
- `postgres_jobs_traces.qnt`, `redis_jobs_traces.qnt`, and
  `check-postgres-traces.ts`, `check-redis-traces.ts` and `jobs-traces.ts`:
  check runs of the real code against the models
- `check.sh`: runs the checks

## What is in the models

Each step is one thing that happens: one SQL statement or one Redis command
or Lua script, a step of a worker, a run of a job, or a fault. A statement or
script is atomic for one job, as the row locks of Postgres and the single
thread of Redis make it.

- `enqueue()`, with or without a key, due now or scheduled
- `retryFailedJob()`, `retryFailedJobs()` and `deleteFailedJobs()`, also at the
  same time as other steps. In Redis, `retry()` is two steps: the `ZSCAN`, then
  the script.
- Workers with their loop: the claim, `nextDueMs()` (Postgres), `wait()` and its
  timer, `jobsChanged`, `wake()`, and `concurrency`
- A run includes the heartbeat (`renew()`), the job function and the final
  `succeed()` or `fail()` (Postgres) or `finishScript` (Redis). The function
  returns, throws an ordinary error or throws `PermanentJobError`.
- The wakeups: `pg_notify()` on commit, `PUBLISH` after the command that adds
  the job, and the connection that listens: it connects, works, breaks without
  a sign, or fails with an error. A `NOTIFY` reaches a worker in a later step.
  A `PUBLISH` reaches the workers in its own step, since the step of the
  `PUBLISH` can come as late as needed.
- Time: a scheduled job becomes due, and a lease ends, at any time. A timer of a
  worker can fire at any time.

Faults:

- A worker stalls longer than `leaseMs`, so its lease ends while it still runs
  the job, or ends it
- A worker process dies, and starts again
- A claim or a finish fails before it ran, or the worker gets an error after it
  ran (like a timeout)
- The `LISTEN` or `SUBSCRIBE` connection breaks, with or without an error

What they leave out:

- Priorities, and more than one queue. A claim takes any job that is due.
- `start()` and `stop()`: a worker runs, or its process dies.
- How long things take. `idleMs`, `pollMs` and `leaseMs` are not numbers, see
  `noMissedWakeup` below. A heartbeat comes in time, unless the worker stalls.
- Jobs that are not registered, args, metrics and logs.
- Data added by older versions of the code (Redis jobs without a lock).
- `listFailedJobs()`, which only reads.

The bounds are at the top of `common.qnt`, and each init action takes some:

| Init action      | Workers | `concurrency` | `delay()` calls | Faults | Admin calls | Used by              |
| ---------------- | ------- | ------------- | --------------- | ------ | ----------- | -------------------- |
| `simulationInit` | 2, or 1 | 1, or 2       | 3               | 2      | 2           | `simulate`           |
| `initFaults`     | 2       | 1             | 1               | 2      | 1           | `verify`, `liveness` |
| `initJobs`       | 2       | 1             | 2               | 0      | 2           | `verify`             |

All have `retry: 1`. With the TLC bounds the workers listen when they start;
after a crash they start at the start. TLC checks every state, so its bounds
are small: `initFaults` has 2 faults, like both wakeup connections that fail,
and `initJobs` 2 jobs, like 2 with the same key, or a retry and a new job at
the same time. Random runs go further. Admin calls are only made when there
is a failed job, since one that finds none does nothing.

## Properties

`allInvariants` has all of them, for each backend:

- `noLostJobs`: at least once. Every job that was added waits, runs, is done,
  or is failed, in one place, or was deleted while it was failed (by
  `deleteFailedJobs()`, or by a new job with the same key in Postgres).
- `failedWhenFinal` checks that a stored job is failed exactly when it has
  `retry + 1` failed attempts or the worker saved a permanent error. A manual
  retry clears both the attempt count and the permanent error flag in the model.
- `attemptsCountFailedRuns`: `attempts` (Postgres) and `attempt` (Redis) only
  count runs that failed.
- `leaseFencing`: only the run that holds the lease renews, ends or fails the
  job. A run whose lease ended, and that another worker took, can not.
- `keyExclusivity`: at most one job with a key waits or runs.
- `keyHeldWhileActive`: the key is held while a job with it waits or runs, and
  free otherwise. It is never leaked, also not after a crash, or a retry at the
  same time.
- `locksOnlyForProcessing` (Redis): the `locks` hash only has jobs that run.
- `noMissedWakeup`: a job that waits is found without the `idleMs` timer. For
  every job that waits or runs, a run renews its lease, or a worker is in its
  loop, is at its `concurrency` (it looks when a job ends), has a wakeup on its
  way, polls, or has a timer for when the job is due or its lease ends. A
  connection that broke without a sign is what `idleMs` is for, so it counts
  too. This is the liveness of the wakeups as a state property: with it, a job
  that can run is found in time, also when a wakeup comes between the claim
  and `wait()`, or while the worker does not listen.

And a temporal property:

- `jobsEnd`: liveness. Every job that is added ends up done, failed, or deleted,
  on every path where the workers, the runs and time go on (`fairness`), also
  without the `idleMs` timer, and when a wakeup connection that failed never
  works again. Faults, `enqueue()` and the admin methods do not have to happen.
  A connection that broke without a sign is found out in the end.

The parts that are the same, and where the backends differ:

|                                                    | Postgres                                           | Redis                                             |
| -------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------- |
| Lease fencing                                      | `locked_by`: a lock id per claim                   | the `locks` hash: a lock id per claim and payload |
| A lease that ended, before another worker takes it | the run can still renew, end or fail the job       | the same                                          |
| A job taken again after its lease                  | the same row and `attempts`                        | moved back to `ready`, with the same payload      |
| The key                                            | the id of the row                                  | `<prefix>key:<jid>`, apart from the job           |
| A new job with the key of a failed one             | deletes the failed one                             | the failed one stays in `failed`                  |
| `retryFailedJob()` of a job whose key is held      | can not happen: there is only one row              | stays failed, returns `false`                     |
| Retry of failed jobs                               | one transaction                                    | `ZSCAN`, then a script per batch                  |
| A worker that dies, or a finish that fails         | runs again after the lease, `attempts` not counted | the same                                          |
| Wakeups                                            | `NOTIFY` on commit                                 | `PUBLISH` after the job is added                  |
| A failed run (`fail()`)                            | no wakeup: the worker looks again itself           | the same                                          |

A job whose run makes the worker die, again and again, runs again after each
lease, and is never failed, in both backends: the attempts only count runs
that threw.

## Run it

```sh
specs/jobs/check.sh
```

It uses Quint from npm, with `npx`. The steps:

- `typecheck`
- `test`: the runs in `postgres_jobs_test.qnt` and `redis_jobs_test.qnt`
- `simulate`: random runs, `SAMPLES` of them (100000 by default)
- `verify`: every state that can be reached, with TLC, from `initFaults` and
  from `initJobs`. It needs Java 17 or newer. Quint downloads Apalache, which
  has TLC, the first time.
- `liveness`: `jobsEnd`, with TLC, from `initFaults`
- `traces`: runs of the real code, see below. Not run without arguments.

Run one or more of them with `check.sh test simulate`.

When you change `postgres-jobs.ts` or `redis-jobs.ts`, change the model the
same way, and add a run to the test file for a new case. Change the steps in
the `*_traces.qnt` file too, when a step changes.

## Traces of the code

The trace check runs the express-extras tests that make a job backend (the
spec files that name `PostgresJobBackend` or `RedisJobBackend`), and checks
that each backend in each test, with its workers, is a run of the model.
The simulation in `src/__tests__/postgresJobs.simulation.spec.ts` gives it
runs in orders the other tests do not have, with lost answers and lost
wakeups: 20 of them when `JOBS_TRACE_DIR` is set, as the check takes about a
second for each. Its `now()` in Postgres is the fake clock of the workers.
A run that loses a wakeup, or the answer of a claim that took jobs, is out
of the model (see below), so about half of them are checked.

```sh
specs/jobs/check.sh traces
```

CI runs it on each push, with `specs/check-traces.sh`, which runs the tests
once for all the trace checks. It needs Postgres, Redis and the packages built,
like the tests. How it works:

1. `postgres-jobs.ts` and `redis-jobs.ts` publish each step of the backend
   and its workers on the `devmoods:express-extras:postgres-jobs` and
   `devmoods:express-extras:redis-jobs` diagnostics channels
   (`postgresJobsTraceChannel`, `redisJobsTraceChannel`), with the state of
   the workers before the step: `running`, what the loop does, the timer,
   `jobsChanged`, `listening` and the jobs that run. They only do that while
   the channel has a subscriber. A statement in a transaction is published
   when the transaction commits.
2. With `JOBS_TRACE_DIR` set, the express-extras tests write the steps to
   NDJSON files in `postgres/` and `redis/` there
   (`src/__tests__/traceCollector.ts`): one trace per backend and test, as the
   Redis tests share one backend.
3. `check-postgres-traces.ts` and `check-redis-traces.ts` turn each trace into
   a `run` of the steps in `postgres_jobs_traces.qnt` or
   `redis_jobs_traces.qnt`, and run them with `quint test` (with
   `specs/lib/traces.ts`, like the other trace checks). Each step must be one
   the model can take. Before each step, the workers of the model must be in
   the state of the code (`agrees()`), and every property must hold.

The code does not know all of the table or the keys, only what its
statements and commands returned. So the steps check that: whether
`enqueue()` added the job (not while one with the key waits or runs), which
jobs a claim took and their attempts, whether a heartbeat, `succeed()`,
`fail()` or the finish script still held the lease, and how many jobs a
retry or a delete found at least.

Where the trace has more steps than the model:

- The claim is two steps: `jobsChanged = false` when it is sent, and the
  reply. The model does both at once. A wakeup that comes while the claim
  runs sets `jobsChanged` again in the code, and so in the trace.
- Time passes when a claim takes a job: the job becomes due, or its lease
  ends, just before. The model does not have time, so the trace gives it:
  a claim and a heartbeat that renewed give when their lease ends or
  earlier (`leaseEnds`), and a claim gives when it took the job or later
  (`claimedAt`). A claim can only end a lease that a run of the trace took
  when `leaseEnds <= claimedAt` (`leaseOver` in `jobs-traces.ts`). Redis
  gets both times from the code, so they are exact. Postgres uses `now()`
  on the server: the code takes `Date.now()` before the statement and after
  it. Both times in a check come from Node, and the lease from Postgres, so
  a fixed offset between the clocks does not matter. Only a clock that
  drifts during one lease does, like Postgres in a Docker Desktop VM can:
  then the check can fail on code that is right.
- `stop()` and `start()` again. The model has a worker that runs or dies;
  the trace has a worker that stopped, whose runs go on.
- A wakeup can reach a worker before the statement or the PUBLISH that sent
  it returns. So a wakeup does not have to be on its way in the model. One
  more wakeup does not break a property.
- `nextDueMs()` can fail (Postgres): the worker polls, like after a failed
  claim.

### What the trace check leaves out

- A claim or `nextDueMs()` that took no job, while the model has one that it
  can take. A job that is added while the claim runs can reach the trace
  before it: Redis runs the commands in the order they were sent, but two
  replies that come together can reach the trace in the other order.
  `noMissedWakeup` checks that the worker finds the job.
- A heartbeat that did not renew, while the model has the lease (Postgres):
  it can run after a later step. One that renewed must have the lease.
- A claim that the worker gets an error for. The trace takes that it did not
  run; with a timeout it could have.
- What the model leaves out (see above). A trace with jobs with more than one
  key, or with other retry counts, with workers with other queues, or a Redis
  worker with more than one queue, is skipped. So is `deleteFailedJobs()`
  with `before`, a failed PUBLISH, and a job that the worker does not have.
  Jobs in queues that no worker of the trace has are left out of it.
- A test that changes jobs by hand, or whose fakes do what Redis or
  Postgres do not, calls `jobsOutOfModel(backend, reason)` from
  `src/__tests__/jobsOutOfModel.ts`. The check skips these, and says how
  many.
- Jobs that another backend or test added: the check skips the trace when a
  claim takes one.
- The state after the last step.
- Backends in other packages or the examples.

The fixtures are traces of the tests with a bug put in the code. The checks
must fail on them (`--expect-failure`), so a check that passes everything is
found:

- `fixtures/postgres/no-wakeup-after-listen.ndjson`: the Postgres worker did
  not call `onJobsChanged()` when `LISTEN` worked, so it did not look for
  the jobs that were added before.
- `fixtures/redis/idle-timer-without-listen.ndjson`: the Redis worker waited
  `idleMs` while it did not listen, and did not poll.
- `fixtures/postgres/claim-before-lease-ends.ndjson` and
  `fixtures/redis/claim-before-lease-ends.ndjson`: the claim took a job one
  second before its lease ended. Only the first steps of the Postgres trace,
  up to that claim.

The tests passed with the first two bugs. With the last one, the tests of
leases that end failed too.

## What it found

Writing and checking the models found these in the code. They are fixed:

- Redis: when the finish of a job that was done failed with an error that was
  not a timeout (like a connection that closed), the job was finished again as
  failed. It got an attempt it did not use, and with `retry: 0` it was put in
  the failed set, though it was done. Now any error is logged, and the job
  runs again when its lease ends, like in Postgres.
- Postgres and Redis: when the `LISTEN` or `SUBSCRIBE` connection failed, an
  idle worker went on waiting for a wakeup, up to `idleMs`, before it polled.
  It now looks for jobs at once, and polls.
- Redis: with a key, the wakeup was sent with the `EVALSHA` that adds the job.
  When Redis did not have the script (after a restart, for example), the
  `EVAL` came after the `PUBLISH`, and the workers could wake up before the job
  was there. The wakeup is now sent after the script, and only when it added
  the job.
- Postgres and Redis: a job that threw a value `String()` can not make text of,
  like `Object.create(null)`, never ended as failed: `jobErrorText()` threw.
  The model says a run that throws always ends, which made us look. Now it
  fails with `[object Object]`. The same for an `Error` whose `stack` is not
  text; with Redis, that one could stop the process.

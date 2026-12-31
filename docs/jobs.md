# Jobs

Jobs run in another process, or in the same one. There are three backends:

| Backend              | Good for                                                                  |
| -------------------- | ------------------------------------------------------------------------- |
| `PostgresJobBackend` | Apps with only PostgreSQL. A job added in a transaction is saved with it. |
| `RedisJobBackend`    | Many jobs a second.                                                       |
| `FaktoryJobBackend`  | The default. Needs a [Faktory](https://contribsys.com/faktory/) server.   |

Give the same backend to `createJobs()` and `createJobWorker()`:

```typescript
import {
  createJobWorker,
  createJobs,
  createRedis,
  RedisJobBackend,
} from '@devmoods/express-extras';

const redis = createRedis();
await redis.connect();
const backend = new RedisJobBackend(redis);
const jobs = createJobs({ queues: ['default'], backend });
const sendEmail = jobs.job(async function sendEmail(address: string) {
  // Send the email here.
});

// In a worker process, import the same job definitions and use their backend.
const worker = createJobWorker({
  backend: jobs.backend,
  queues: jobs.queues,
  jobs: [sendEmail],
});
await worker.start();
await sendEmail.delay('person@example.com');
// On shutdown: await worker.stop(); await redis.close();
```

In an app, give the worker to `impress()` with `resources.worker(worker)`. It
then starts and stops with the app (see [Start, health and shutdown](app.md)).
The Faktory worker adds its `SIGTERM` and `SIGINT` listeners in `start()`.
`start()` rejects when the worker can not start, for example when the Faktory
server can not be reached. The app then stops the resources that started.

## Options

All backends take queue, priority, schedule (`at`) and retry options. Set them
on the job definition, or for one job in `delay()`, where they replace the
options of the definition:

```typescript
const sendReminder = jobs.job(async function sendReminder(bookingId: string) {
  // Send the reminder here.
});

await sendReminder.delay(booking.id, {
  // The day before check-in.
  at: new Date(booking.checkIn.getTime() - 24 * 60 * 60 * 1000),
  priority: 10,
});
```

- An option that is `undefined` in `delay()` keeps the one of the definition.
- A `queue` in `delay()` that is not one of the queues throws.
- `at` is a `Date` or an ISO 8601 string.
- Faktory runs the highest `priority` from 1 to 9 first, default 5. Redis and
  Postgres take any number, default 0.
- `delay()` returns the job id. When `enqueue()` fails, `delay()` logs the
  error with `jobId` and `jobName` (not `args`, which can hold secrets like
  login links or one-time codes) and rethrows it.

With Redis and Postgres, delivery is at least once, so a job must be fine to
run twice.

## Skip retries for a permanent error

Postgres and Redis retry a job up to 25 times by default. Set `retry: 0` to
skip retries for every error. To skip retries only for a particular failure,
throw `PermanentJobError` from the job. The worker counts the attempt, logs
the error once and keeps the job in [Failed jobs](#failed-jobs). You can
still retry it by hand.

For example, this job sends to one address. It stops when the mail server
reports a missing mailbox (`550 5.1.1`) for that recipient. `email.send()`
does not make this choice for you. Other 5xx replies can mean the sender
needs to fix the mail setup.

```typescript
import { createEmail, PermanentJobError } from '@devmoods/express-extras';

const email = createEmail();
const sendWelcome = jobs.job(async function sendWelcome(to: string) {
  try {
    await email.send({ to, subject: 'Welcome', message: 'Hello!' });
  } catch (cause) {
    if (
      cause instanceof Error &&
      'command' in cause &&
      cause.command === 'RCPT TO' &&
      'response' in cause &&
      typeof cause.response === 'string' &&
      /^550[ -]5\.1\.1(?:\s|$)/.test(cause.response)
    ) {
      throw new PermanentJobError('No such mailbox', { cause });
    }
    throw cause;
  }
});
```

Throw the error itself. Wrapping it in another error leaves the usual
retry policy in place. The job can still run again if the worker loses
its lease or cannot save the failure.

Faktory handles `PermanentJobError` like any other error. Its server decides
whether to retry.

## Add a job only once

Give a `key` to add a job only once, for example for a webhook that can come
twice. While a job of the same name with the same key waits, runs or waits to
retry, `delay()` adds nothing:

```typescript
await processStripeWebhookJob.delay(event, { key: event.id });
```

- The job id is then `<jobName>:<key>`, and `delay()` returns it also when it
  added nothing.
- The job that waits keeps its own options, also `at`.
- The key is free again when the job is done or in the failed list, so a
  job that comes later runs again. Postgres replaces a failed job with the new
  one. Redis keeps the failed one in its `failed` set.
- A retried failed job takes its key again, and stays failed when another job
  holds the key (see [Failed jobs](#failed-jobs)).
- Redis holds the key in `<prefix>key:<jobName>:<key>`. Delete it if you delete
  a job by hand.
- A key is 1 to 1000 bytes.
- Faktory does not take keys: `delay()` with a key throws.

## PostgreSQL

`PostgresJobBackend` keeps the jobs in a PostgreSQL table, so an app with jobs
needs only PostgreSQL. Write the table to a new migration:

```bash
bin/server manage jobs-migration > db/migrations/4_jobs.sql
```

Keep the SQL in the file, and do not import `postgresJobsTableSql()` in a
migration: a migration must do the same thing after you upgrade. When an
upgrade changes the table, a test finds it, and you add a migration for the
change:

```typescript
import { postgresJobsTableDiff } from '@devmoods/express-extras';

test('the jobs table is what this version of express-extras needs', async () => {
  // One line per column, index or constraint that differs.
  expect(await postgresJobsTableDiff(postgres)).toEqual([]);
});
```

`--table` and `{ table }` choose another table name. The check makes the table
in a schema of its own and rolls it back, so it needs the CREATE privilege on
the database. See [`examples/trips`](../examples/trips) for both.

```typescript
const backend = new PostgresJobBackend(postgres, { concurrency: 5 });
const jobs = createJobs({ queues: ['default'], backend });

await postgres.transaction(async () => {
  await postgres.query(sql`INSERT INTO bookings ${sql.spreadInsert(booking)}`);
  // Saved with the booking, or not at all.
  await sendConfirmation.delay(booking.id);
});
```

A job added inside `postgres.transaction()` is saved when the transaction
commits, and dropped when it rolls back. So there is no job for data that was
not saved, and no data without its job.

Workers take jobs with `FOR UPDATE SKIP LOCKED`, the highest `priority` first,
from all their queues. With more than one queue (or expired leases), a claim
briefly locks more candidate rows than it takes, so another worker claiming at
the same time may skip them and take a lower-priority job first. An idle worker
does not poll: `enqueue()` sends a
`NOTIFY`, and the worker listens on a connection of its own, outside the pool.
Between wakeups it waits for the next scheduled job or lease, but at most
`idleMs` (default 5 seconds). While it can not listen, it polls every second
(from the moment the connection fails, also for a worker that waits), and tries
to listen again after `idleMs`, then twice as long each time, up to 1
minute. Give `listenConnectionString` when queries go through PgBouncer in
transaction mode.

Retries, leases and `concurrency` work as for Redis. A job that is done is
deleted. A failed job stays in the table with `failed_at` and
`last_error` (see [Failed jobs](#failed-jobs)). The backend also takes `table`
(default `express_extras_jobs`) and `leaseMs`. `worker.stop()` waits for
Postgres without a limit, so set `query_timeout` on `createPostgres()` if it
must not.

A table in PostgreSQL is fine for hundreds of jobs a second. For many more, the
updates and deletes give autovacuum a lot of work. Use Redis for such queues.

## Redis

The Redis worker runs one job at a time by default, retries failures with
exponential backoff, and takes back jobs when the lease of a worker ends. Each
claim gets its own lock ID in `<prefix><queue>:locks`, so a stalled worker
cannot extend or finish a reservation that another worker took back. Failed
jobs stay in the `failed` sorted set of the queue, with the
last error in `lastError` (see [Failed jobs](#failed-jobs)).

With more than one queue, a worker looks in all of them in one call to Redis. It
takes turns between the queues that have jobs. `priority` only counts inside a
queue. If Redis runs in cluster mode, the keys of all these queues must be in one
hash slot: use a `keyPrefix` with a hash tag, like `{jobs}:`.

Options: `keyPrefix`, `leaseMs`, `stopTimeoutMs`, `concurrency` and `idleMs`.
The default prefix is `REDIS_KEY_PREFIX` followed by `jobs:`.

An idle Redis worker does not poll. `enqueue()` publishes a wakeup on
`<prefix><queue>:wakeup`, and the worker listens on its own connection
(`redis.duplicate()`). Between wakeups it waits for the next scheduled job or
lease, but at most `idleMs` (default 5 seconds), so jobs added without a wakeup
are still found. While the wakeup connection is down, the worker polls every
100 ms, from the moment it gets the error. If it cannot subscribe, it tries
again after `idleMs`, then twice as long each time, up to 1 minute.

Set `concurrency` to run more jobs at the same time in one worker, for example
jobs that wait on email or HTTP. Jobs can then end in another order than they
started:

```typescript
const backend = new RedisJobBackend(redis, { concurrency: 5 });
```

`worker.stop()` lets the running jobs finish. If Redis does not answer, it gives
up on each command after `stopTimeoutMs` (default 5 seconds). A job that was
taken or done at that time can run again when its lease ends. When the command
that ends a job fails or times out, the worker logs it, and the job runs again
when its lease ends. A job that was done is not counted as failed. When that
command fails every time, like on a Redis replica that is read-only, the job
runs again after each lease and never ends as failed: look for the log.

`redis.close()` also waits for Redis to answer, without a limit. Use
`closeRedis(redis)` after `worker.stop()`. It destroys the client when Redis
does not answer in time.

## Faktory

`FaktoryJobBackend` needs the `faktory-worker` package. Install it in your app:

```sh
pnpm add faktory-worker
```

Without it, the first job and `worker.start()` throw and say so.

Jobs added at the same time, or soon after each other, share one Faktory
client. It closes when no job was added for `keepAliveMs` (default 1 second),
so a script that adds a job still exits. `await backend.close()` closes it at
once:

```typescript
const backend = new FaktoryJobBackend({ keepAliveMs: 5000 });
```

Faktory has its own web UI for failed jobs.

## Failed jobs

`PostgresJobBackend` and `RedisJobBackend` keep jobs that ran out of retries,
threw `PermanentJobError` or were unknown to the worker. When you have fixed
the cause, run them again:

```typescript
// The last to fail first, at most `limit` (default 100).
const failed = await backend.listFailedJobs({ queue: 'default', limit: 20 });
// { id, jobName, queue, args, attempts, failedAt, lastError }

await backend.retryFailedJob(failed[0].id); // false when it is not failed
await backend.retryFailedJobs({ jobName: 'sendEmail' }); // how many
await backend.deleteFailedJobs({ before: new Date('2026-12-01') }); // how many
```

- A retried job runs now, and gets all its retries again.
- A Redis job with a `key` stays failed while another job with the key waits or
  runs. In Postgres that job replaced the failed one.
- `queue` and `jobName` are optional filters. Without `queue`, the Redis backend
  looks for queues with `SCAN`.
- These need Redis 6.2 or newer.

The same as management commands:

```typescript
registerJobCommands(jobs.backend);
// Or, for a RedisJobBackend: the client must be connected, so give it as a
// resource. Each command connects it first and closes it after.
registerJobCommands(backend, { resources: [resources.redis(redis)] });
```

```bash
bin/server manage jobs failed --queue default --limit 20 # --json for the whole error
bin/server manage jobs retry <id>
bin/server manage jobs retry --all --job-name sendEmail # also --queue
bin/server manage jobs delete-failed --before 2026-12-01 # default: now
```

## Testing

With `PostgresJobBackend`, a test that runs in a transaction can run the jobs it
added. No worker can see them, since the transaction never commits.
`runPostgresJobs()` from `@devmoods/express-extras/vitest` runs them inside it:

```typescript
import { runPostgresJobs } from '@devmoods/express-extras/vitest';
import { testIsolation } from '@devmoods/postgres/vitest';

const isolate = testIsolation(postgres);

test(
  'a booking sends an email',
  isolate.transaction(async () => {
    // `email` is what `createEmail()` returned, and `sendEmailJob` calls
    // `email.send()`. Nothing is sent.
    const send = vi.spyOn(email, 'send').mockResolvedValue();
    onTestFinished(() => send.mockRestore());
    await createBooking({ email: 'ola@example.com' });

    // The names of the jobs it ran
    expect(await runPostgresJobs(postgres, { jobs: [sendEmailJob] })).toEqual([
      'sendEmail',
    ]);

    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ to: 'ola@example.com' }),
    );
  }),
);
```

So the test also sees when a job is dropped with a transaction that rolls back,
and what the arguments look like after JSON.

- It runs the jobs one at a time until none is due, also the jobs that these
  jobs add. The highest `priority` is first, then the earliest `at`. Jobs without
  `at` run in the order they were added. A worker does not promise that for jobs
  from one transaction.
- It runs jobs from all queues, also those no worker takes.
- `jobs` and `jobContext` are the same as for `createJobWorker()`. It rejects
  when it finds a job that is not in `jobs`.
- When a job fails, it rejects with the error of the job, and the jobs after it
  do not run. There are no retries, but the job stays, so the next call runs it
  again. Not when a query in the job failed: then Postgres refuses all queries
  until the transaction is rolled back.
- A job with an `at` that is later than now stays in the table.
- Give `table` if the backend has another one than `express_extras_jobs`.
- It runs and deletes all jobs it can see. Only call it in a transaction or a
  database that is for the test, like with `testIsolation()`. Wait for one call
  before the next, else a job can run twice.

There is no such helper for Redis and Faktory. [`examples/trips`](../examples/trips)
has `takeEmails()` in `src/__tests__/utils.ts`, which runs the jobs and returns
the emails.

## Metrics

All three backends record metrics with `metrics` from
`@devmoods/observability`, like `http_request_duration_seconds`:

- `jobs_enqueued_total` (counter) with `job` and `queue`, when `delay()` added
  the job. So not when a job with the same `key` waits or runs. A job added in
  a Postgres transaction that rolls back is counted too.
- `job_duration_seconds` (distribution) with `job`, `queue` and `outcome`.
  The outcome is `succeeded`, `retried` or `failed`. A job counts as `failed`
  when it runs out of retries. Redis and Postgres also count it as `failed`
  if it throws `PermanentJobError` or the worker does not know the job.
- `job_lag_seconds` (distribution) with `job` and `queue`: how long a job
  waited for a worker after it was due. Alert when it grows. A job that runs
  again after its lease ended counts from when it was due, and a failed job you
  retry counts from the retry.

`job` is the name of the job function.

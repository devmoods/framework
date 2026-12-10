# @devmoods/express-extras

> Express evolved: Type-safe routing, elegant transactions, and production-ready patterns for modern Node.js

## Connect-compatible Trie router (no Express dependency)

`@devmoods/express-extras` ships its own fast, Connect-compatible Trie router built directly on `node:http` (no `express` dependency). Standard `(req, res, next)` Connect middleware (`helmet`, `cookie-parser`, `serve-static`, `body-parser`, `vite.middlewares`) works out of the box.

- Path syntax follows Express 5: `/:id` for params, `{/:id}` for optional parts, `/*path` for named wildcards (`string[]`), and `/{*path}` to also match `/`.
- `impress()` and `createRouter()` both return a callable `TypedRouter`. Mount sub-routers directly with `app.use('/api/v1', api)`—the `routes` command and OpenAPI spec discover them automatically.
- Route methods (`.get`, `.post`, `.put`, `.patch`, `.delete`, `.all`) allow omitting `{}` when no validation schema is needed.
- `before()` initializes `req.body` to `{}` when body parsers are enabled.
- Use the standalone `sendFile(req, res, filePath, options?)` helper (backed by `send`) to stream files.

**Migration from Express 5:**

- Remove `express` and `@types/express` from app dependencies; import `Request`, `Response`, `RequestHandler`, `ErrorRequestHandler`, `NextFunction`, and `Application` from `@devmoods/express-extras`.
- Replace `mount(app, path, router)` with `app.use(path, router)` and drop `.getRouter()` calls on `TypedRouter` instances.
- Replace `res.sendFile(file, opts, cb)` with `await sendFile(req, res, file, opts)` and `express.raw()` with `rawParser()`.
- In `@devmoods/sentry`, `Sentry.expressIntegration()` is replaced by `devmoodsHttpIntegration()` (configured automatically by `sentryOptions()`).
- Behavioral differences from Express 5:
  - Routing is case-sensitive, wildcards (`/*name`) must be trailing, and invalid Express 4 syntax (`/:id?`, `*`, regex groups) is treated as literal text rather than throwing.
  - No automatic `OPTIONS`/`Allow` responses, no `next('route')`/`next('router')`, no ETag/304 in `res.send()`, and rewriting `req.url` in middleware does not re-match later routes.
  - Final handlers on `app.get/post/...` are always wrapped in `asyncMiddleware()` (returned values are sent as responses and CSRF checks apply).

## Get ready

_Extremely opinionated_ set of utilities for cranking out production-ready Node.js apps in a timely manner. We assume you are using PostgreSQL as the main database and Redis for data you don't want in Postgres. Background jobs can use [Faktory](https://contribsys.com/faktory/), Redis or PostgreSQL.

- Only works with [ECMAScript Modules (ESM)](https://nodejs.org/api/esm.html)
- Connect-compatible Trie router on `node:http` with first-class `async`/`await` and type safety.

```typescript
const router = createRouter();

router.put(
  '/posts/:id',
  {
    request: type({ title: 'string' }),
    response: type({ id: 'number', title: 'string' }),
  },
  async (req) => {
    await delay(1000);
    return {
      id: req.params.id,
      ...req.body,
    };
  },
);
```

- Clean graceful shutdown procedures and built-in health checks. Runs perfectly in Kubernetes.
- PostgreSQL with transactions and migrations

```bash
bin/dx manage migrate up
```

```typescript
await postgres.transaction(() => {
  const post = await postgres.get<{ title: string }>(
    sql`SELECT title FROM posts WHERE id = ${id} FOR UPDATE`,
  );

  await postgres.query(
    sql`UPDATE posts SET ${sql.spreadUpdate({ title: post.title.split('').reverse().join('') })} WHERE id = ${id}`,
  );

  try {
    // Nested transactions with savepoints
    await postgres.transaction(() => {
    })
  } catch () {
  }

  throw new Error('please rollback');
});
```

- CSRF protection
- Built in auth backends! Email+password, passwordless, easy to extend with more
- OpenAPI v3 generator
- Redis
- Server-sent events with interchangeable Redis, Postgres and in-memory Pub/Sub backends

```typescript
import {
  createEventStream,
  MemoryEventStreamBackend,
} from '@devmoods/express-extras';

const eventStream = createEventStream(new MemoryEventStreamBackend(), {
  schema: type({ type: "'reviewsUpdated'" }),
});

app.get('/events', eventStream.sse({ channels: () => ['reviews'] }));
await eventStream.publish('reviews', { type: 'reviewsUpdated' });
```

The schema is checked at runtime. `publish()` rejects with a `ValidationError` (from `@devmoods/fetch`)
when the message does not match. Each subscriber validates incoming messages again
before sending them to the client, because other processes can publish straight to
the Redis or Postgres channel. Invalid messages are logged as a warning and dropped.
Clients receive the schema output, so transforms are applied.

`MemoryEventStreamBackend` requires no external service. Channels are local to each
backend instance; reuse an instance to connect multiple event streams in the same
process. Messages are delivered to current subscribers and are not retained.
Use `new RedisEventStreamBackend(redis)` to share events across processes.
All subscribers of one backend share a single connection from `redis.duplicate()`,
open while at least one subscriber is open, so open streams take one Redis
connection, not one each. If that connection fails, all its subscribers are
closed and get `onError`; `createEventStream()` then ends the open streams, so
clients reconnect and do not miss messages sent while it was down.

`new PostgresEventStreamBackend(postgres)` uses PostgreSQL `LISTEN`/`NOTIFY`
with an instance from `createPostgres()`. An optional `{ namespace: 'my-app' }`
second argument isolates applications sharing a database; the default is `events`.
Logical channel names are hashed to fit PostgreSQL's identifier limit.

All subscribers of one backend share a single connection of its own, from
`postgres.connectClient()`, open while at least one subscriber is open. It is
outside the pool, so open streams never take connections that queries need.
Listening requires a direct or session-pooled connection; transaction-pooling
proxies cannot preserve `LISTEN` sessions. Give `listenConnectionString` to
listen somewhere else than `postgres` connects, for example straight to the
database when queries go through PgBouncer. If the listening connection fails,
all its subscribers are closed and get `onError`; `createEventStream()` then
ends the open streams, so clients reconnect and get a new connection.

On shutdown, `await eventStream.close()` ends the open streams. The shared
connection closes with the last subscriber. `await backend.close()` closes it
at once, and rejects new subscribers after that.

Postgres messages must be smaller than 8000 UTF-8 bytes. Notifications published
inside `postgres.transaction()` are delivered only after commit, and discarded on
rollback; repeated identical notifications in one transaction may be combined.
Messages are not retained for disconnected subscribers. See the
[PostgreSQL NOTIFY documentation](https://www.postgresql.org/docs/current/sql-notify.html).

`publish()` returns the subscriber count for memory, the number of backends
(connections) that got it for Redis, and `undefined` for Postgres, which does
not provide a count. Consumers should not depend on a count
when using interchangeable backends.

- Slack/Discord client for sending operational notifications
- CLI commands inspired by Django's management commands

```bash
bin/dx manage --help
```

```typescript
registerManagementCommand((command, cli) => {
  command('hello').action(() => {
    cli.writeLine('Hello World');
  });
});
```

- Delayed/async jobs with interchangeable Faktory, Redis and PostgreSQL backends

`createJobs({ queues })` continues to use Faktory by default. Pass the same backend
to `createJobs` and `createJobWorker` to use Redis:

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

**Migration:** `createJobWorker()` and `JobBackend.createWorker()` now return
the worker, not a promise. Remove `await` before `createJobWorker(...)`
(`@typescript-eslint/await-thenable` flags it). A custom `JobBackend` must
return the worker from `createWorker()` too. The Faktory worker adds its
`SIGTERM` and `SIGINT` listeners in `start()`, not when it is created.

All backends support queue, priority, schedule (`at`), and retry options. Set
them on the job definition, or for one job in `delay()`, where they replace the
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

An option that is `undefined` in `delay()` keeps the one of the definition.
A `queue` in `delay()` that is not one of the queues throws.
`at` is a `Date` or an ISO 8601 string. Faktory runs the highest `priority`
from 1 to 9 first, default 5. Redis and Postgres take any number, default 0.
`delay()` returns the job id.

The Redis worker processes one job at a time by default, retries failures with
exponential backoff, and recovers jobs when a worker's reservation expires.
Delivery is at least once, so handlers should tolerate duplicate execution. Jobs
that exhaust their retries remain in the queue's `failed` sorted set, with the
last error in `lastError`. See [Failed jobs](#failed-jobs). The Redis
backend accepts an optional `keyPrefix`, `leaseMs`, `stopTimeoutMs`,
`concurrency` and `idleMs`; its default prefix is `REDIS_KEY_PREFIX` followed by
`jobs:`.

Give a `key` to add a job only once, for example for a webhook that can come
twice. While a job of the same name with the same key waits, runs or waits to
retry, `delay()` adds nothing:

```typescript
await processStripeWebhookJob.delay(event, { key: event.id });
```

The job id is then `<jobName>:<key>`, and `delay()` returns it also when it
added nothing. The job that waits keeps its own options, also `at`. The key is
free again when the job is done or used up its retries, so a job that comes
later runs again. Postgres replaces a failed job
with the new one, Redis keeps the failed one in its `failed` set. A retried
failed job takes its key again, and stays failed when another job holds the
key (see [Failed jobs](#failed-jobs)). Redis holds the key in
`<prefix>key:<jobName>:<key>`: delete it if you delete a job by hand. A key is
1 to 1000 bytes. Faktory does not take keys: `delay()` with a key throws.
Update the workers before code that adds jobs with keys: an older Redis worker
does not free the key.

Jobs added at the same time, or soon after each other, share one Faktory client.
It closes when no job was added for `keepAliveMs` (default 1 second), so a
script that adds a job still exits. `await backend.close()` closes it at once:

```typescript
const backend = new FaktoryJobBackend({ keepAliveMs: 5000 });
```

An idle Redis worker does not poll. `enqueue()` publishes a wakeup on
`<prefix><queue>:wakeup`, and the worker listens on its own connection
(`redis.duplicate()`). Between wakeups it waits for the next scheduled job or
lease, but at most `idleMs` (default 5 seconds), so jobs added without a wakeup
are still found. While the wakeup connection is down, the worker polls every
100 ms. If it cannot subscribe, it tries again after `idleMs`, then twice as
long each time, up to 1 minute.

Set `concurrency` to run more jobs at the same time in one worker, for example
jobs that wait on email or HTTP:

```typescript
const backend = new RedisJobBackend(redis, { concurrency: 5 });
```

Jobs can then end in another order than they started.

`worker.stop()` lets the running jobs finish. If Redis does not answer, it gives
up on each command after `stopTimeoutMs` (default 5 seconds). A job that was
claimed or done at that time can run again when its lease ends. `redis.close()`
also waits for Redis to answer, without a limit. Use `closeRedis(redis)` after
`worker.stop()`, which destroys the client when Redis does not answer in time.

`PostgresJobBackend` keeps the jobs in a PostgreSQL table, so an app with jobs
needs only PostgreSQL. Write the table to a new migration:

```bash
bin/server manage jobs-migration > db/migrations/4_jobs.sql
```

Keep the SQL in the file, and do not import `postgresJobsTableSql()` in a
migration: a migration must do the same thing after you upgrade. When an upgrade
changes the table, a test finds it, and you add a migration for the change:

```typescript
import { postgresJobsTableDiff } from '@devmoods/express-extras';

test('the jobs table is what this version of express-extras needs', async () => {
  // One line per column, index or constraint that differs.
  expect(await postgresJobsTableDiff(postgres)).toEqual([]);
});
```

`--table` and `{ table }` choose another table name. The check makes the table
in a schema of its own and rolls it back, so it needs the CREATE privilege on
the database. See `examples/trips` for both.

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
from all their queues. An idle worker does not poll: `enqueue()` sends a
`NOTIFY`, and the worker listens on a connection of its own, outside the pool.
Between wakeups it waits for the next scheduled job or lease, but at most
`idleMs` (default 5 seconds). While it can not listen, it polls every second,
and tries to listen again after `idleMs`, then twice as long each time, up to 1
minute. Give `listenConnectionString` when queries go through PgBouncer in
transaction mode.

Retries, leases and `concurrency` work as for Redis. A job that is done is
deleted. A job that used up its retries stays in the table with `failed_at` and
`last_error`. See [Failed jobs](#failed-jobs). The backend also takes `table` (default
`express_extras_jobs`) and `leaseMs`. `worker.stop()` waits for Postgres
without a limit, so set `query_timeout` on `createPostgres()` if it must not.

A table in PostgreSQL is fine for hundreds of jobs a second. For many more, the
updates and deletes give autovacuum a lot of work; use Redis for such queues.

All three backends record metrics through `metrics` from
`@devmoods/observability`, like `http_request_duration_seconds`:

- `jobs_enqueued_total` (counter) with `job` and `queue`, when `delay()`
  added the job, so not when a job with the same `key` waits or runs. A job
  added in a Postgres transaction that rolls back is counted too.
- `job_duration_seconds` (distribution) with `job`, `queue` and `outcome`:
  `succeeded`, `retried`, or `failed` when the job will not run again: it
  is out of retries, or, with Redis and Postgres, unknown to the worker.
- `job_lag_seconds` (distribution) with `job` and `queue`: how long a job
  waited for a worker after it was due. Alert when it grows. A job that runs
  again after its lease ended counts from when it was due, and a failed job you
  retry counts from the retry. Redis jobs added by versions before this one
  have no lag.

`job` is the name of the job function.

#### Failed jobs

`PostgresJobBackend` and `RedisJobBackend` keep the jobs that used up their
retries. When you have fixed the cause, run them again:

```typescript
// The last to fail first, at most `limit` (default 100).
const failed = await backend.listFailedJobs({ queue: 'default', limit: 20 });
// { id, jobName, queue, args, attempts, failedAt, lastError }

await backend.retryFailedJob(failed[0].id); // false when it is not failed
await backend.retryFailedJobs({ jobName: 'sendEmail' }); // how many
await backend.deleteFailedJobs({ before: new Date('2026-12-01') }); // how many
```

A retried job runs now, and gets all its retries again. A Redis job with a
`key` stays failed while another job with the key waits or runs. In Postgres
that job replaced the failed one. `queue` and `jobName`
are optional filters. Without `queue`, the Redis backend looks for queues with
`SCAN`. These need Redis 6.2 or newer. Redis jobs that failed before this
version have `lastError: null`. Faktory has its own web UI for this.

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

`withDeadline(task, ms)` rejects with a `TimeoutError` when the task is not done
in time. The task itself goes on. Use it for work that takes no `AbortSignal`:

```typescript
await withDeadline(() => worker.stop(), 10_000).catch((error) =>
  logger.error(error),
);
```

To close Redis, use `closeRedis(redis)`: it also destroys the client when the
time is up.

- Validation of HTTP requests using [Standard Schema](https://github.com/standard-schema/standard-schema), including [`jsonSchema()`](https://json-schema.org/) and [arktype](https://arktype.io/).
- Logging helpers to write well-formatted contextual JSON logs to `stdout`

```typescript
const logger = getLogger();

logger.info('hello world', { foo: 'bar', baz: 10 });
// {"level":"info","hostname":"machine.local","pid":43149,"name":"default","message":"hello world","foo":"bar","baz":10,"time":"2024-01-02T17:25:28.610Z","v":1}
```

- Request local context using [AsyncLocalStorage](https://nodejs.org/api/async_context.html) (e.g. request ids)
- [RFC 7807 Problem Details for HTTP APIs](https://tools.ietf.org/html/rfc7807) by default
- Uses [Sentry](https://sentry.io/) for external error monitoring
- [The Twelve-Factor App](https://12factor.net/)

## Start, health and shutdown

Give `impress()` the things the app opens, in the order they start. `start()`
starts them before the app listens, and a `SIGTERM` stops them in the reverse
order, after the server is drained. `/health` runs their checks.

```typescript
import { closeSentry } from '@devmoods/sentry';

const app = impress({
  resources: [
    // First, so it is flushed last.
    { name: 'sentry', afterShutdown: () => closeSentry() },
    resources.postgres(postgres),
    resources.redis(redis, { connectTimeoutMs: 10_000, stopTimeoutMs: 5000 }),
    resources.worker(worker, { stopTimeoutMs: 10_000 }),
    { name: 'event-stream', beforeShutdown: () => eventStream.close() },
  ],
  onStart() {
    auth.assertConfig();
  },
});
```

An `AppResource` has a `name` and any of these:

- `start()`: in list order, before `onStart()`. When one fails, or
  `onStart()` or `listen` fails, the ones that started are stopped again, and
  `start()` rejects. Calling `start()` again does not start them twice.
- `healthCheck(type)`: all at the same time, with `healthCheck()`, inside
  `healthCheckTimeoutMs` (default 2 seconds). One that fails gives a 503.
- `beforeShutdown()`: before the server drains, after `beforeShutdown()`. Stop
  taking new work here, like closing event streams.
- `stop()`: after the server is drained and `onShutdown()`, one at a time.
  With `stopTimeoutMs`, the app goes on when it is not done in time.
  `destroy()` is called when it fails or times out.
- `afterShutdown()`: last, after `afterShutdown()`.

The shutdown hooks run in reverse list order, and only for resources that
`start()` started. A shutdown hook that fails, of a resource or of
`impress()`, is logged, the rest still run, and the process exits with code 1.
Before, a failing `beforeShutdown()` or `onShutdown()` skipped the rest. `app.stop()` only stops the server; it leaves the
resources open, so tests can use them.

`resources.postgres(postgres)` pings with `SELECT 1` and ends the pools.
`resources.redis(redis)` connects (`connectRedis`), pings and closes
(`closeRedis`). `resources.worker(worker)` starts and stops a job worker, with
a 10 second deadline by default.

Code that runs once and ends, like a management command, uses
`withResources(list, fn)`: it starts the list, runs `fn`, and runs
`beforeShutdown`, `stop` and `afterShutdown` after it, also when `fn` throws.
`cli.wrap(action, { resources })` does the same for one command:

```typescript
registerManagementCommand((command, cli) => {
  // Connects to Redis only for this command, and closes it after.
  command('seed').action(
    cli.wrap(() => seed(), { resources: [resources.redis(redis)] }),
  );
});

// Ends the pools when the command is done, also when it fails.
await withResources([resources.postgres(postgres)], () =>
  runManagementCommands(),
);
```

**Migration:** `healthCheck()` now has a deadline too (`healthCheckTimeoutMs`,
default 2 seconds). Before, it had none.

## Routes and OpenAPI

`parseRoutes()`, `toOpenAPISpec()`, `createDocsRouter()` and the `routes` management command list the routes of an app (`impress()`) or any router from `createRouter()`. Mount sub-routers directly with `use()`:

```typescript
const api = createRouter();
app.use('/api/v1', api);

api.use('/users', usersRouter);
api.use('/docs', createDocsRouter(app, { version: 1 }));
```

A router has `get()`, `post()`, `put()`, `patch()`, `delete()` and `all()`. The OpenAPI spec has the routes with paths under `/api/`. Optional parts of a path, like `{/:id}`, give one OpenAPI path with and one without them. You can also pass a single `TypedRouter` in place of the app; the paths are then relative to it.

## Auth sessions

`AUTH_JWT_SECRET` and `CSRF_SECRET` are only read when they are used, so a
server without them starts and gives `500` on the first login or page. Call
`auth.assertConfig()` and `assertCsrfConfig()` in `onStart` to fail at start
instead. `manage` commands do not run `onStart`, so they still work without the
secrets.

```ts
const app = impress({
  onStart() {
    auth.assertConfig(); // throws "AUTH_JWT_SECRET is not set"
    assertCsrfConfig(); // throws "CSRF_SECRET is not set"
  },
});
```

A login starts a session. It is stored in the `tokenStorage` and lives until
logout or until it is not used for `AUTH_TOKEN_EXPIRES` seconds.

`POST /logout` redirects to `loginUrl` when the client asks for HTML, like a
form post does. Other clients, like `fetch`, get `204`. With the default CSRF
strategy, use `fetch`: a form can not send the `X-CSRF-Token` header. With
`strategy: 'fetch-metadata'` a plain form works (see
[CSRF protection](#csrf-protection)).

**Migration:** it always redirected before. A client that reads the redirect
must go to the login page itself, or send `Accept: text/html`.

`auth.endSessions(userId)` ends all sessions of one user. Use it when the
credentials of a user change, or for "log out everywhere":

```ts
await updateUser(user.id, { email: newEmail });
await auth.endSessions(user.id);
```

`EmailAndPasswordAuthProvider` does this by default: after
`POST /change-password` has called `onPasswordChanged` (also when it throws),
all sessions of the user are ended, so a stolen session does not survive a
password reset. The user must log in again with the new password. Pass
`endSessionsOnPasswordChange: false` to keep the sessions.

Good to know:

- Sessions started before the upgrade to this version end too.
- With an ended session, a request gets `401` and `POST /token/refresh`
  answers `{ token: null, user: null }`.
- Temporary tokens and OTP challenges are not touched.
- It works with any `TokenStorage`. There is no scan: `endSessions` stores a
  new "session epoch" for the user under `session-epoch:<userId>`, and a
  session is only valid in the epoch it was started in. The session keys of
  ended sessions are removed when they are used the next time, or when they
  expire.
- The auth middleware reads the epoch on every request with a token, so it
  does one more `tokenStorage.get` than before. It reads the epoch and the
  session at the same time, so it does not wait longer for the storage.
- A small race is left: a login that has checked the old password, but has
  not started its session yet when the password changes, still gets a
  session.

### Unverified accounts

Somebody can sign up with the email of another person and a password, and wait
for the real owner to log in. If your app has password signup, take the account
back when the owner proves the address:

```ts
async function claimAccount(user: User): Promise<void> {
  if (user.isEmailVerified) {
    return;
  }
  // In this order: no new sessions with the old password, then end the ones
  // that are there. Verified last, so a failure is done again next time.
  await updateUser(user.id, { password: '' });
  await auth.endSessions(user.id);
  await markUserEmailAsVerified(user.id);
}

PasswordlessAuthProvider({
  onEmailProved: claimAccount,
  // ...
});
```

- `PasswordlessAuthProvider` calls `onEmailProved` after the token or OTP is
  checked and before the session is made, so `endSessions` does not end the
  new one. The user is loaded again after it.
- `GoogleAuthProvider` has no such hook. Call `claimAccount` in
  `getOrCreateUserFromUserIdentifier` when you connect an account that has the
  same email.
- A password reset also proves the address. Mark the email as verified in
  `onPasswordChanged`, after you have saved the password and called
  `endSessions`, or the next login by email removes the new password.
- The link for `POST /verify-email` keeps the password and the sessions, and
  `claimAccount` does nothing after it. Ask the user to confirm that they made
  the account before you send the request. This is also needed when your app
  requires email verification.
- Tokens and codes that are already sent still work when the email of a user
  changes. Do not change it before the new address is proved, or an old token
  proves the wrong address.

See `examples/cabins/src/api/auth.ts`.

## Temporary tokens

`auth.createTemporaryToken(user, { purpose })` makes a token for one thing. It
only works where the same purpose is asked for:

```ts
const token = await auth.createTemporaryToken(user, { purpose: 'invite' });
await auth.verifyTemporaryToken(token, user, { purpose: 'invite' });
```

The built-in providers use these purposes:

- `password-reset`: `POST /change-password`
- `verify-email`: `POST /verify-email`
- `passwordless-login`: `POST /passwordless/login`
- `google-login`: the `state` of the Google login

A token without a purpose works for all of them, so a link with it can also
change the password. Always set a purpose on tokens you create yourself.

Without `purpose`, `verifyTemporaryToken` only accepts tokens without one.
`verifyTemporaryToken(token, user, false)` still works, and is the same as
`{ consume: false }`.

**Migration:** tokens that are already sent work until they expire. But the
tokens in `onPasswordResetRequest`, `onEmailVerificationRequest` and
`onLoginRequest` now have a purpose. If you verify them yourself with
`auth.verifyTemporaryToken`, pass the purpose. The tokens are also longer, and
the routes now take up to 512 characters instead of 256. Check your own limits.
`AUTH_JWT_SECRET` is now required: an empty secret throws an error when creating
or verifying access or temporary tokens instead of signing temporary tokens with
an empty key.

## CSRF protection

`before({ csrf: true })` checks the token of all unsafe requests (not `GET`,
`HEAD` or `OPTIONS`) to everything that is registered after it. That includes
plain Express handlers and routers, and unknown URLs. Use `exempt` for requests
that need no token:

```ts
app.use(
  before({
    csrf: { exempt: (req) => req.path === '/webhooks/deploy' },
  }),
);
```

`before()` still parses the JSON body of exempt requests. A webhook that checks
a signature of the raw bytes (Stripe does) must be registered before it, with
its own `before({ json: false })`.

`csrf()` is the same check as a middleware, for a part of the app. It can not
turn off the check of a `before()` that has run. `cookieName` and
`sessionIdentifier` must be the same in both.

Call `assertCsrfConfig()` in `onStart`, so a server without `CSRF_SECRET` fails
at start (see [Auth sessions](#auth-sessions)).

**Migration:** only handlers with `route()` or `createRouter()` were checked
before. Now other unsafe requests without a token get `403` too, and before
other middleware (like `auth.protect()` or a rate limit) has run.
`csrf({ exempt: true })` on a route came too late to work with this, so it
throws. Move it to `exempt` in `before()`. CSRF cookies are now signed with
length-prefixed HMAC-SHA256, so cookies created by older versions are replaced
on the next SSR render (or rejected on unsafe requests until refreshed), and
cookies with a `__Host-` or `__Secure-` prefix always set `Secure`.

### Strategies

There are two ways to check a request. Choose one per app.

- `double-submit` (default): a random token in an `httpOnly` cookie, signed
  with `CSRF_SECRET`. The client sends it in the `X-CSRF-Token` header. Get it
  from `generateCsrfToken()`, or from `options.csrfToken` in SSR.
- `fetch-metadata` (opt-in): check the `Sec-Fetch-Site` and `Origin` headers
  that the browser sends. No secret, cookie, token or `/csrf` endpoint.

```ts
app.use(
  before({
    csrf: {
      strategy: 'fetch-metadata',
      // Only needed for a frontend on another site
      trustedOrigins: ['https://app.example.com'],
    },
  }),
);
```

`fetch-metadata` checks unsafe requests like this (the same as Go's
`net/http.CrossOriginProtection`):

| `Sec-Fetch-Site`          | `Origin`                              | Result |
| ------------------------- | ------------------------------------- | ------ |
| `same-origin` or `none`   | any                                   | allow  |
| `same-site`, `cross-site` | in `trustedOrigins`                   | allow  |
| `same-site`, `cross-site` | other or missing                      | `403`  |
| missing                   | missing                               | allow  |
| missing                   | `PUBLIC_URL`, the request, or trusted | allow  |
| missing                   | other                                 | `403`  |

A request with neither header is not from a browser (a script, a Bearer
client, a test), or from a very old browser. It is allowed, also with a cookie.
The `SameSite` auth cookie protects old browsers.

Why use it:

- Less to set up and get wrong: no `CSRF_SECRET`, no `<meta>` tag, no token to
  fetch, and no old token in cached HTML or offline-first apps.
- Plain HTML forms work.
- Bearer and server-to-server clients need no `exempt`.

It is about as secure as `double-submit`, not more. Both block other sites,
also sibling subdomains (`same-site`), and XSS beats both. Things to know:

- Browsers send `Sec-Fetch-Site` only over HTTPS or to `localhost`. On plain
  `http://` (like a LAN IP in development) only `Origin` is checked. It must
  match `PUBLIC_URL` or the request origin, so set `PUBLIC_URL` and
  [`trust proxy`](#client-ip) right. On a `403` the `csrf` logger logs the
  expected and the received origin.
- A frontend on another site (with `AUTH_COOKIE_SAME_SITE=none`) needs its
  origin in `trustedOrigins`.
- `assertCsrfConfig()` is not needed. `generateCsrfToken()` gives `''` and
  sets no cookie, so SSR gives an empty `options.csrfToken`, and a `/csrf`
  endpoint keeps working without `CSRF_SECRET`. Clients that still send
  `X-CSRF-Token` keep working, the header is not read. So you can switch the
  server first and clean up the client later. Keep the `/csrf` endpoint while
  old cached clients call it.
- `createTestClient()` sends neither header, so its requests are allowed. Send
  `Sec-Fetch-Site: cross-site` to test a rejected request.

`csrf()` and `route()` use the strategy of `before()`. `csrf({ strategy })`
can choose another one for a part of the app.

## Email

In production (`NODE_ENV=production`), `createEmail()` only sends over TLS. It
uses STARTTLS, or TLS from the start on port 465. When the SMTP server does not
offer TLS, `send` throws, and no login or mail is sent.

Set `EMAIL_REQUIRE_TLS` to `true` or `false` (or pass `requireTLS`) to choose it
yourself, like `false` for Mailpit or a mail relay on localhost.

**Migration:** production sent mail without TLS when the server did not offer
it. Check that your SMTP server has STARTTLS before you upgrade, or set
`EMAIL_REQUIRE_TLS=false`.

## Redis

`createRedis()` makes a client for `REDIS_URL`. `connectRedis(redis)` connects
it, and gives up after `timeoutMs` (default 5 seconds).

When Redis is connected but does not answer, a command waits for good, and so
does the request that sent it. Set `commandTimeoutMs` to reject it instead:

```typescript
const redis = createRedis({ commandTimeoutMs: 2000 });
```

It also covers commands that wait to be sent while Redis is down, and clients
from `redis.duplicate()`. A command that timed out may still have run in Redis.
`redis.close()` and blocking commands like `BLPOP` do not time out. It is off by
default.

`redis.close()` waits for the commands that are sent, without a limit.
`closeRedis(redis, { timeoutMs })` closes the client, or destroys it when Redis
has not answered after `timeoutMs` (default 5 seconds). It resolves with `false`
when it had to destroy the client.

The rate limiter, `RedisTokenStorage` and `RedisJobBackend` run Lua scripts
with `EVALSHA`, so Redis does not get the script each time. When Redis does not
have it, for example after a restart, they send it once with `EVAL`. Use
`defineLuaScript(source)` and `runLuaScript(redis, script, { keys, arguments })`
to do the same for your own scripts.

When the command that ends a Redis job times out, the job worker logs it and does
not count the job as failed. The job is still reserved, so it runs again when its
lease ends.

## Rate limiting

```typescript
const registrationLimit = rateLimit(redis, {
  namespace: 'user-registration',
  max: 2,
  windowSizeInSeconds: 3600,
});
router.post('/users', registrationLimit, createUser);
```

Each policy requires a stable, nonempty `namespace`. Use the same namespace,
`max`, window, and key function across application workers that share a quota.
Use distinct namespaces for independent policies. Do not generate namespaces
randomly at startup: that would give each worker a separate allowance.

The default key is `req.ip`. `getKey(req)` can return an authenticated user ID
or another application-defined identity. `max` and `windowSizeInSeconds` must
be positive safe integers, with the window also safely representable in
milliseconds. They default to 100 requests and 60 seconds.

This is a fixed window starting at the first accepted request. One atomic Redis
script checks and consumes the allowance and maintains its expiry, including
repairing counters with a missing TTL. Rejected requests do not increment the
counter or extend the window. As with any fixed-window limiter, a client can
spend one allowance just before expiry and another just after it.

Responses include `X-RateLimit-Limit` and `X-RateLimit-Remaining`; rejected
requests receive 429 with `Retry-After` in seconds. Redis and key-generation
errors are forwarded to Express error handling without admitting the request.
Redis must allow `EVAL` and the script's `GET`, `PTTL`, `SET`, `PEXPIRE`, and
`INCR` commands. The limiter uses `EVAL` directly, so script cache eviction or
Redis restart requires no application-side cache recovery. Counters depend on
Redis retaining its data; eviction or data loss resets the affected allowances.

`registrationLimit.clear(key)` resets one identity in that namespace.
`registrationLimit.clearAll()` uses `SCAN` and `UNLINK` to reset only that
namespace and returns the number of keys actually deleted. Clearing requires
`DEL`, `SCAN`, and `UNLINK` permissions. `clearAll()` is not atomic with requests
arriving during the scan; pause traffic if a complete reset is required.

**Migration:** `namespace` is now required. Update every `rateLimit` call and
deploy matching policies across workers. Counters use a new `rate-limit:v2:`
key format, so upgrading starts fresh allowances; old counters are not reused
or removed by the new clearing methods. Drain old workers when switching over
to avoid enforcing independent old and new quotas during a rolling deployment.

## Cache

`createCache(adapter)` takes a `createMemoryCacheAdapter()` or a
`createRedisCacheAdapter(redis)`. `cache.wrap(key, options, fn)` and
`cache.decorate(options, fn)` call `fn` on a miss and store the result.

```ts
const cache = createCache(createRedisCacheAdapter(redis));

const regions = () =>
  cache.wrap('cabins:regions', { expiresMs: 60_000 }, () => listRegions());
```

Misses on the same key share one call to `fn` while it runs, so a hot entry
that expires under load runs `fn` once per process, not once per request. All
waiting callers get the same value, or the same error. Errors are not cached.
Treat the value as read-only, since callers share it. `cache.set(key)` and
`cache.clear(key)` make later calls skip a running `fn`, and its result is
not stored. Calls in other processes do not share it. Give `fn` a timeout:
while it runs, all calls for the key wait on it.

## Client IP

`impress()` and `createExpressServer()` set Express' `trust proxy` from the
`trustProxy` option. The default, `DEFAULT_TRUST_PROXY`, is
`'loopback, uniquelocal'`: it trusts loopback and private addresses. `req.ip`
is then the first public address in `X-Forwarded-For`, counted from the right.

Behind Cloudflare and nginx on the same server, that is the client address,
but only when:

- nginx sets `$remote_addr` to the client, with `set_real_ip_from` for the
  Cloudflare ranges and `real_ip_header CF-Connecting-IP`, when Cloudflare
  connects to nginx directly. Without it, nginx appends the Cloudflare edge,
  and `req.ip` is the edge.
- All traffic comes through Cloudflare. A firewall that only lets Cloudflare
  in does this. Clients that reach nginx or a load balancer directly can write
  `X-Forwarded-For` themselves.
- A load balancer on a private network in between runs in TCP mode. If it adds
  the Cloudflare edge to `X-Forwarded-For`, like in HTTP mode, or when nginx
  sets `$remote_addr` from PROXY protocol, `req.ip` is the Cloudflare edge.

If a proxy with a public address shows up in the chain, add its ranges:

```ts
const app = impress({
  trustProxy: `${DEFAULT_TRUST_PROXY}, 173.245.48.0/20`,
});
```

**Migration:** the default was `true`. That trusts all of `X-Forwarded-For`, so
clients could pick their own `req.ip` and get past the rate limiter. Apps where
a proxy with a public address connects straight to the app now see that proxy's
address in `req.ip`, and `req.secure` is false. Pass the proxy's ranges in
`trustProxy`. A hop count works too, but only when no client can reach the app
through fewer proxies than that; else clients can pick their own `req.ip`.
`trustProxy: true` gives the old behaviour back, but it can be spoofed.

## Server-side rendering

`createSsrMiddleware()` from `@devmoods/express-extras/vite/ssr` calls `render(req, options)` in your `src/entry-server.tsx`. It is synchronous and does no I/O when created, so you can mount it on a module-level `impress()` app without starting Vite or reading the build manifest during management commands. Pass `{ name: 'ssr', start: () => ssr.start(), stop: () => ssr.stop() }` in `impress({ resources })` to initialize before listening and close Vite on shutdown; if `start()` is not called (such as in tests), it initializes on the first request. Return a `Response` with the whole document as a stream from `renderToReadableStream()`, and the server streams it to the browser. The status, headers and `Set-Cookie` of the `Response` are sent. A redirect can be returned or thrown as a `Response`.

```tsx
export async function render(req: Request, options: SsrRenderOptions) {
  const context = await query(req); // the loaders run here
  if (context instanceof Response) {
    return context; // a redirect
  }
  const stream = await renderToReadableStream(<Document />, {
    nonce: options.nonce,
    signal: req.signal,
    bootstrapModules: options.assets.scripts,
    bootstrapScriptContent: `window.store = ${json}`,
  });
  return new Response(stream, {
    status: context.statusCode,
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  });
}
```

- `options.assets` has the URLs of the client entry (`scripts`), the modules it imports (`modulePreloads`) and the CSS (`styles`). Load the CSS with `preinit(href, { as: 'style', precedence: 'default' })` from `react-dom`, so it is in `<head>` before the page shows. With the dev server, `styles` is the CSS that the server modules import, so the page has its styles before the JS runs.
- Render `<title>` and `<meta>` where they belong. React puts them in `<head>`.
- The client hydrates the whole document: `hydrateRoot(document, <Document />)`. Import `@vitejs/plugin-react/preamble` first in the client entry, for HMR.
- Put `nonce={options.nonce}` on every inline `<script>` you render. React adds it to its own.
- The status is sent with the first byte. Do redirects, 404 and auth in the loaders, before `renderToReadableStream()`.
- `options.fetch()` calls the app in the same process, with no HTTP request. Use it in loaders on the server in place of calls to your own API. A path is read from the origin of the page. The call runs as the visitor of the page: it gets the request id and the logged-in user of the page request, so auth does not run again. See [`examples/cabins`](examples/cabins).

`render()` can still return `{ html, context, status }`. Then render `{options.placeholders}` once, as a text child in `<head>`, and the server swaps it for the head HTML: title, meta, links, scripts, CSS and JS. This renders the page twice and sends nothing before all of it is done, so prefer the `Response`.

**Migration:** `createSsrMiddleware()` is now synchronous and returns the middleware directly instead of a `Promise`—drop `await` when calling it, and register `ssr.start()` / `ssr.stop()` as a resource if you want eager startup and clean Vite shutdown. `options.placeholders` is now a random token for each request, and only that token is filled in. `{{ ssr-title }}` and the other `{{ ssr-* }}` placeholders written by hand in the template are no longer filled in; render `{options.placeholders}` in `<head>` instead. Bare `<script>` tags no longer get the CSP nonce added; set `nonce={options.nonce}` on them. The server logs a warning when the rendered page has no `options.placeholders`.

## Calling the app in the process

`createAppFetch(app)` gives a `fetch()` that calls an Express app (or any `(req, res)` handler) in the same process, with no port and no TCP connection. The body streams, so event streams work too. The app runs in the async context of the caller, so it sees the caller's database transaction.

Called while handling a request, the call runs as the same visitor: it gets the request id, the logged-in user and the IP address of that request, and the auth middleware does not check the token again. `isSubrequest(req)` tells such a request apart.

`createTestClient(app)` uses it, so tests with an Express app need no port. Pass a `Server` (`createServer(app)`) to test over HTTP, for example for something that needs a real socket.

**Migration:** `createTestClient(app)` with an Express app no longer opens a port. Pass `createServer(app)` for tests that need a real socket or a port in `response.url`.

## Client builds

`defineViteConfig()` from `@devmoods/express-extras/vite` uses `base: '/'`, like Vite itself. Asset paths are then absolute, so nested URLs like `/trips/1` work in a client-only app. For an app on a sub path, set `base: '/my-path/'`.

**Migration:** the default was `''`, which gives relative asset paths. Pass `base: ''` to get it back.

## Build tools are optional

The running server does not need Vite or the OpenAPI generator, so they are optional peer dependencies. `pnpm prune --prod` removes them. Add what you use to the `devDependencies` of your app:

| You use                                          | Add to `devDependencies`                                                                             |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `defineViteConfig()` (`vite build`, Vitest)      | `vite` (8 or newer), `@vitejs/plugin-react`, `@rolldown/plugin-babel`, `babel-plugin-react-compiler` |
| The Vite dev server (`VITE_USE_DEV_SERVER=true`) | `vite`                                                                                               |
| Bundle analysis (`VITE_ANALYZE=true`)            | `sonda`                                                                                              |
| The `generate-api` management command            | `@hey-api/openapi-ts`, `typescript` (6, not 7)                                                       |

```bash
pnpm add -D vite @vitejs/plugin-react @rolldown/plugin-babel babel-plugin-react-compiler @hey-api/openapi-ts typescript@6
```

If one is missing, the error names the package. Before 0.78 these came with `@devmoods/express-extras`, so apps that upgrade must add them.

## Request logs and the `aid` cookie

`before()` logs two lines per request: `http request` when it starts, and `http response` with the status and duration. The `http response` line is always logged: also when a middleware in `before()` fails, and when the client goes away before the response is done (then it has `aborted: true`, no `status` if no headers were sent, and no `http_request_duration_seconds` metric is recorded).

- `logRequestStart: false` logs the `http request` line at `debug` level, so you get one line per request.
- `anonymousCookie: false` turns off the `aid` cookie, a random id set on every request without one, and read with `useAnonymousSession()`. It defaults to `cookies`.

The defaults may change in the next major version.

## Logger factories

`getLogger()` logs to the default logger factory. `setGlobalLoggerContext()` and `addDefaultLoggerOutput()` change it for the whole process.

`createLoggerFactory()` makes a factory with its own `outputs`, `level` and `getContext`. It does not use the global ones, so two can run in one process, for example in tests. Inside `factory.run(fn)`, all `getLogger()` loggers, also the ones in the library, use that factory. Code started there keeps it, like requests to a server that starts listening inside `run()`. A connection or timer keeps the factory it was created in, so create each app's Redis and Postgres clients inside its own `run()`:

```typescript
const logs = createLoggerFactory({
  level: 'debug',
  getContext: () => ({ requestId: useRequestId() }),
});

await logs.run(() => server.start());

logs.getLogger('billing').info('always logs to this factory');
```

A logger made with its own `outputs` or `level` (from `createLogger()`) keeps them in any factory. Its own `getContext` is added to the factory's.

## Validation, errors, logging, and utilities

**Migration:**

- **Validation (`validateSchema` / `validateStandardSchema`):** nested Standard Schema / ArkType issue paths are now joined with `.` (`"a.b"`) instead of `,` (`"a,b"`), and root-level issues use `"/"` instead of `""`. Update clients reading `body.<key>` keys from `400` responses accordingly.
- **Client HTTP errors (`errorHandler`):** exposed 4xx errors (`expose === true`, such as malformed JSON or oversized bodies from `body-parser`) now return their 4xx status as an `ApiError` and log at `warn`, instead of returning `500` and logging at `error`.
- **Route status tuples (`route()`):** returning `[status, body, headers?]` is only treated as a status tuple when `status` is an integer in `100..599` (and `headers`, when present, is a plain non-array object). Plain numeric arrays like `[1, 2]` or `[200, 201, 202]` are sent as JSON arrays.
- **Logging (`createLogger`):** extra fields in `context` can no longer overwrite the reserved envelope fields (`level`, `name`, `message`, `time`, `v`).
- **Slack (`createSlack`):** throws an error eagerly when `dryRun` is `false` and `webhookUrl` is empty, matching `createEmail()`.
- **Environment parsing (`readEnv.number`):** empty or whitespace-only values now return `defaultValue`, and non-numeric or non-finite values throw instead of returning `0` or `NaN`.
- **Signal handlers (`impress` / `createExpressServer`):** the `SIGTERM` / `SIGINT` handlers are now added by `start()`, not when the app is created. An app that listens some other way (like `app.server.listen()`) gets Node's default on a signal, and `onShutdown` does not run. Call `start()`, or `app.terminate()` from your own signal handler (it exits the process when done).

## Goals

- Time-to-market and top-notch developer experience.

## Non-goals

- Support for multiple different database vendors and job processing systems.

## Examples

There are two complete apps:

- [examples/cabins](./examples/cabins): a site for booking cabins, with **server-side rendering**.
- [examples/trips](./examples/trips): a trip planner that is **offline-first**, with `@devmoods/sync-engine`.

## Configure

Put environment variables in `.env` at the application will automatically read those on startup. For test configuration in unit and integrations tests, use `.env.test`.

`loadConfig()` checks every variable before it throws. When more than one is invalid, it throws an `AggregateError` that lists all of them, one per line (`Config KEY (ENV_NAME): message`). `loadConfig()` does not add the raw value itself, but the message comes from the parser: the built-in `t.number`, `t.boolean` and `t.enum` include the bad value, so custom parsers for secrets should not.

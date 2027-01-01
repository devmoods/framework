# Upgrading

What to change in your app when you upgrade `@devmoods/express-extras`, newest
first. For `@devmoods/postgres`, see
[its README](../packages/@devmoods/postgres/README.md).

## After 0.85.0

Not released yet.

### The server build of the pages is loaded at start

In production, the SSR middleware imported `dist/server/entry-server.js` on the first
page, and other requests waited while it loaded. Now `start()` of the middleware
does it. The first page after a deploy is faster, and the app listens
a bit later. You only need to do something if:

- a module that `src/entry-server.tsx` imports reads something at import that is
  made later in the start, like in `onStart()` or in a resource after the one that
  calls `ssr.start()`: read it in `render()`, or move that resource first. An error
  at import is logged at start, and then all pages fail until the app starts again.
- your start has a tight time limit, like a startup probe: Cabins listens about 0.3
  seconds later.

### The OpenAPI spec has the real errors, and the answers of the auth routes

The body of an error is now the schema `Problem`, with `reason`, and each route has
`4XX` and `5XX` too. The auth routes have the status and the body they answer
with. See [Errors in the spec](router.md#errors-in-the-spec). The routes answer the
same as before. You only need to do something if:

- you have made types or a client from the spec: make them again. The error types
  get the keys `'4XX'` and `'5XX'`. Many auth routes have another status than `200`
  now, like `201` for a login, so `PostAuthLoginResponses[200]` is now
  `PostAuthLoginResponses[201]`. `GetAuthGoogleLoginResponses` is gone, since that
  route only redirects.
- your code casts the answer of `GET /auth/me` or `POST /auth/token/refresh`, which
  was `unknown`: the user is now an object with any fields, so a cast of it can
  need `as unknown as User`.
- your app does not use `errorHandler()`, or answers errors in another way: all 4xx
  and 5xx errors in the spec have `Problem` now, before only `400` had a body. Give
  `createDocsRouter()` your own `Problem`, and save the JSON of that route as
  `openapi.json` before you run `manage generate-api`. `manage routes --openapi`
  can not change it.
- you add your own `components` to what `toOpenAPISpec()` returns: keep
  `components.schemas.Problem`, since the errors point to it.
  `createDocsRouter()` keeps both by itself.

### The user is read at the same time as the session

The auth middleware waited for the session before it called `getUserById`. Now it
does both at the same time, so with sessions in Redis, a request from a logged-in
user waits for one round trip less. You only need to do something if your
`getUserById` does more than read the user, like saving when they were last seen:
it is now also called for a token that is valid, but where the session has ended.
Do that after the auth middleware instead, when `auth.useCurrentUser()` has a
user. See
[End all sessions of a user](auth.md#end-all-sessions-of-a-user).

### Emails in a row use one SMTP connection

`createEmail()` made a new connection for each email. Now a connection stays open
for one second after an email, and the next email can use it, see
[Email](email.md#email). You only need to do something if:

- you call `email.transporter.close()`: `send` throws after that, but not for an
  email with its own `auth`. Before, it still worked for all emails.
- a script must end right after its last email: call
  `email.transporter.close()` then.
- a test mocks `nodemailer` and reads the options given to `createTransport()`:
  they are now in `options` of the transport it gets.

### At most three passwords are hashed at once

Before, many logins at once could use all threads in the pool of Node, and then
reading a file had to wait for them. Now one thread is left free, unless the
pool has only one. To hash more at once, set `UV_THREADPOOL_SIZE` (default 4), see
[Many logins at once](auth.md#many-logins-at-once).

### Start fetching a CSRF token early

`createCsrfFetch()` now returns a fetch function with a
[`preloadToken()` method](csrf.md#double-submit). Existing calls work as
before. If a test double has type `ReturnType<typeof createCsrfFetch>`,
give it that method too, or use `typeof fetch` if the code only calls it.

### A Redis job worker looks in all its queues in one call

A `RedisJobBackend` worker with more than one queue ran one script for each queue.
Now one script gets the keys of all the queues. You only need to do something
if Redis runs in cluster mode and the hash tag is in the queue names: then use a
`keyPrefix` with a hash tag, see [Redis](jobs.md#redis). Jobs under the old prefix
are not moved, so let the workers empty the queues before you change it.

### A failed `delay()` no longer logs job `args`

When `enqueue()` failed, `delay()` logged the serialized `args` in the
`failed to create job` error log (and sent them to logger outputs such as
Sentry). For email jobs that included password reset links, magic-link tokens
and one-time codes. Now `delay()` logs `jobId` and `jobName` without `args`,
matching the worker logs (see [Jobs](jobs.md#options)).

### `manage show-config` hides `BASIC_AUTH`

`show-config` now also shows `[redacted]` for strings in keys named `AUTH` or
that end in `_AUTH`, like `BASIC_AUTH` (also `basicAuth` in an object), and for
such query params in URLs (see [Management commands](management-commands.md)).
A script that reads them from its output must add `--reveal`. 0.85.0 and older
printed them in full. If you ran it where others can read the output, like in a
CI log, change the password.

## 0.85.0

### Browsers keep the JS and CSS of an SSR app

`createSsrMiddleware()` sent all files with `Cache-Control: public, max-age=0`, so
a browser asked for the JS and CSS again on each page load. Now files with a Vite
hash in the name get `public, max-age=31536000, immutable`. You need to do
something if you have your own file names in the Vite config, or do not want a CDN
to keep the files, see [Caching of JS and CSS](ssr.md#caching-of-js-and-css).

### Slack errors no longer have the webhook URL

When a post failed, `postMessage()` from `createSlack()` logged and threw the
error from `fetch`, which can have the webhook URL. Now it is a `SlackError`
without the URL, see [Slack](email.md#slack). If you read
`error.response.status`, read `error.httpStatus`.

Upgrade `@devmoods/sentry` too. Sentry also got the URL of each post, as a span
and a breadcrumb. Now requests to Slack and Discord webhooks are not recorded,
see [Webhook URLs](logging.md#webhook-urls).

Old logs, failed jobs and Sentry events can still have the URL. If others can
read them, make a new webhook and delete the old one.

### Login and password reset tokens are hidden in the request log

A token from `auth.createTemporaryToken()` in the path, like in
`/auth/forgot/<token>`, was logged in the `url` and `path` of the request log.
Who could read the log could use the token until it was used or too old. Now it
is logged as `[redacted]`, see [Request logs](logging.md#request-logs). The
`referer` now hides the query params in `redactQuery` too.

The tokens in old logs stop working after `AUTH_TEMP_TOKEN_EXPIRES` seconds
(default one hour). Upgrade `@devmoods/sentry` too so Sentry hides tokens,
`referer` and OAuth query params (`code`, `state`, and so on) in error events,
spans and breadcrumbs, see
[Redacting URLs in Sentry](logging.md#redacting-urls-in-sentry). The log of a
proxy in front of the app can still have new ones.

`initSentry()` and `sentryOptions()` now throw a `TypeError` when your
`beforeSendSpan` does not match `traceLifecycle`. Wrap it with
`Sentry.withStaticSpan()` when `traceLifecycle` is `'static'`, and only then.

### A `409` from Postgres has no values from the database

When a query breaks a constraint, `errorHandler()` and `toProblem()` answered
with the `detail` from Postgres. For a `CHECK` or `NOT NULL` constraint, that is
the whole row, also columns like a password hash. Now the answer only has the
message, like `duplicate key value violates unique constraint
"users_email_key"`, and not `Key (email)=(ola@example.com) already exists.`
after it. `logError()` leaves the values out of the log in the same way.

If your client reads the values from the answer, catch the `IntegrityError` and
throw your own `Conflict()`. If you need them in the log, read `error.detail` in
`onError`. An answer you make yourself from `error.message` still has them.

`@devmoods/sync-engine` does the same with the `reason` of a rejected edit, so
`onReject` no longer gets the `detail`. That is also so for the `detail` of a
`raise exception` in a trigger: put what the user must see in the message.

### A password login no longer hides that something is down

`POST /login` of `EmailAndPasswordAuthProvider` answered `401` for every error,
also when the database or the `tokenStorage` was down. Now such an error goes to
your error handler, and `errorHandler()` answers `500`. Change this:

- **Check what your `login` does for an unknown email.** Throw a
  `DoesNotExistError` from `@devmoods/postgres` or `Unauthorized()`, or return
  `null` (this is new). A plain `Error`, or a `TypeError` from reading
  `user.password` when there is no user, now gives a `500`. That shows which
  emails have an account.
- If your `login` catches the error from `verifyPassword`, throw the same error
  again, or `Unauthorized()`. A new plain `Error` gives a `500`.
- `onUserLoggedIn` that throws a plain `Error` to stop a login now gives a `500`.
  Throw `Forbidden()` to answer `401` as before.
- If your login page says "wrong password" for every error, only do so for `401`,
  and for `400`: an email under 4 characters or a password under 8 gives that, as
  before. Or set `minLength` on the inputs.

A wrong password or an unknown email is now logged as a `warn`, and not as an
error, so it is not sent to Sentry. See
[Errors in `login`](auth.md#errors-in-login-of-emailandpasswordauthprovider).

### Logins go back to the page the user came from

See [Go back to the page the user came from](auth.md#go-back-to-the-page-the-user-came-from)
for how to use it with Google and email links. These things change by themselves:

- `auth.protect()` and `auth.middleware()` add `?next=` with the path of the page
  when they redirect to `loginUrl`. Update tests that check the exact URL.
- When Google sends an error, like when the user says no, the browser goes to
  `loginUrl` with `?error=google_login`. Before, it went to `/`.
- With `AUTH_COOKIE_SAME_SITE=strict` (the default), the Google callback answers
  a browser with `200` and a page that sends it on, and not with a `302`. Before,
  the first page after the login did not get the session cookie, so a page
  rendered on the server looked logged out.
- `onLoginRequest` gets a fifth argument, `next`. You can leave it out.

If your login page reads `next` itself, check it with `getSafeNext()` from
`@devmoods/express-extras/client`. A check like `/^\/(?![/\\])/` is not enough:
browsers skip a tab in a URL, so `/<tab>/evil.example` is another site.

### Sessions are listed, with IP and user agent

Each login now saves its IP address and user agent in the `tokenStorage`, for
the new `auth.listSessions()`. They are personal data, so check if your privacy
policy must say so. See [List the sessions of a user](auth.md#list-the-sessions-of-a-user)
for how long they are kept. Sessions from before the upgrade still work, but are
not listed.

A `TokenStorage` of your own must extend the `TokenStorage` class, to get the
new method `add()`. Override it with something atomic, like `SET` with `NX` in
Redis.

While servers with the old version still run, do not use
`endSessions(userId, { except })`: they also end the session to keep.

### Changing the email of a user

The new `ChangeEmailAuthProvider` does it with a code from the old and the new
address, see [Change email](auth.md#change-email). If your app changes the email
itself, call `auth.endTemporaryTokens(user.id)` after `auth.endSessions(user.id)`,
or a login link that is already in the old inbox still works until it expires.

### Fewer defaults for our own apps

Some defaults were only for our own apps. Add the ones you need:

- The CSP of `before()` no longer allows `*.cdn-apple.com` in `connect-src`
  and `script-src`. To allow it again:

  ```ts
  app.use(
    before({
      cspDirectives: (defaults) => ({
        ...defaults,
        'connect-src': [...defaults['connect-src'], '*.cdn-apple.com'],
        'script-src': [...defaults['script-src'], '*.cdn-apple.com'],
      }),
    }),
  );
  ```

- `before()` no longer serves an empty script at `/analytics.js`, and the
  dev server of `defineViteConfig()` sends only `/api` to the app. To serve
  it, set `ANALYTICS_SCRIPT=/analytics.js` in your `.env`, or pass
  `before({ analyticsScript: '/analytics.js' })`. In a client-only app, also
  pass `defineViteConfig({ proxy: ['/api', '/analytics.js'] })`.
- `jsonSchema()` throws on `$enumNames`, `$bitiforms` and `$forms`, like on
  other keywords Ajv does not know. Pass them:
  `jsonSchema(schema, { keywords: ['$enumNames'] })`. `validateBody()` and
  the other `validate*()` functions take no keywords, so wrap such a schema
  in `jsonSchema()` first.

`jsonSchema()` now compiles on one shared Ajv, so make each schema once, like
at the top of a module, not in a handler. The OpenAPI spec still has only the
paths under `/api/`, but you can change it now, see
[Routes and OpenAPI](router.md#routes-and-openapi). In the same way, the Vite
dev server still answers on `<project>.local`, `<project>.test` and
`*.ts.net`, but you can change it with `allowedHosts`, see
[Dev server](vite.md#dev-server).

### Install `faktory-worker` yourself

`faktory-worker` is now an optional peer dependency, loaded the first time a
`FaktoryJobBackend` or a Faktory worker needs it. Apps on Redis or Postgres
jobs no longer need it, unless they type-check without `skipLibCheck`: our
types still name `faktory-worker`. `FaktoryJobBackend` is the default backend of
`createJobs()`, so if you use Faktory, add it to your app:

```sh
pnpm add faktory-worker
```

Without it, the first job and `worker.start()` throw and say what to install.
`arktype` is no longer a peer dependency: `GoogleAuthProvider` checks its query
with `jsonSchema()`. Keep it if your app uses it.

### `@devmoods/sync-engine`: bump the epoch after a restore

When you restore a backup of the database, bump the epoch of each space past
every value it had since the backup (`epoch + 1` if nobody bumped it since).
Without it, clients can keep rows the backup does not have. See "Restore a
backup" in [its README](../packages/@devmoods/sync-engine/README.md).

The client no longer merges an edit into one it has sent, as that push could
arrive late and undo the edit. Tabs that still run an older client, until
they reload, can still do it.

### `@devmoods/sync-engine`: really delete old deleted rows

`prune({ before, deletedRows: true })` now also deletes the rows that users
deleted before `before`. Without `deletedRows` it only deletes operation IDs, as
before. See "Housekeeping" in
[its README](../packages/@devmoods/sync-engine/README.md).

The change log now decides for a row that is gone from the space, like one you
deleted or moved to another space with SQL and then called `touch` for. An
insert of it, or of a child of it, is dropped. Before, the insert made the row
again, or was rejected if another space has the ID, and the child was rejected.

### `@devmoods/fate`: fate 3.3

`@devmoods/fate` needs `@nkzw/fate` 3.3 (`~3.3.0`). Native fate 2 and 3
clients and servers can not talk to each other, so upgrade `@nkzw/fate` and
your client (`react-fate`) together, and deploy the client and the server
together. See
[Upgrading to fate 3.0](https://fate.technology/guide/upgrading-to-3). In
short:

- fate 3 sends the arguments of fields, like `first` of a nested list, in
  `selectionArgs`. A query that calls `resolveSourceById()` must pass its
  whole `input`, and a mutation `{ select, selectionArgs }`. Else nested
  lists are not paged.
- Remove `live.allowLegacyConnections`.
- Requests you build by hand, like in tests, use `version: 4`, and the
  arguments of fields go in `selectionArgs`.

### `trustProxy` checks the prefix of a subnet

A subnet in `trustProxy` with a bad prefix, like `10.0.0.0/33` or
`10.0.0.0/8x`, makes `impress()` throw `Invalid trustProxy subnet`. Before,
`/8x` was read as `/8`, and `/33` threw a `RangeError` from Node. An
IPv4-mapped subnet with an IPv6 prefix, like `::ffff:10.0.0.0/104`, works now:
it is `10.0.0.0/8`.

### A `sessionIdentifier` with a lone surrogate throws

The CSRF `sessionIdentifier` must not have a lone surrogate (half of a UTF-16
pair, like `'\uD800'`). Such a request gets a 500. The HMAC gets the
identifier as UTF-8, where each lone surrogate is U+FFFD, so two sessions
could share their tokens. A random session ID, an email or a user ID has
none.

### `/health` sets no cookie, and logs less

`/health` no longer sets an `aid` cookie, and logs the `http request` line at
`debug`, not `info`. The `http response` line is still logged at `info`.
Change log queries that count `http request` lines for `/health`.

### Auth failures are logged at `warn`

`auth.middleware()` and `auth.protect()` log a `401` or `403` (an expired
session, no user, permission denied) at `warn` on the `auth` logger, not at
`error`, so they no longer go to Sentry. Other errors there are still logged
at `error`. Change alerts that count on the old `error` lines.

A `getUserById` that throws still gives `401`. It is logged at `error` too,
unless it throws a `DoesNotExistError` (a user that is gone). If your
`getUserById` throws another error for a missing user, throw
`DoesNotExistError` from `@devmoods/postgres` instead.

### `@devmoods/config`: no `NaN`, and required variables

In the next release of `@devmoods/config`:

- `t.number()` without a default gives `undefined` for a missing value, not
  `NaN`, and is typed `number | undefined`. `t.enum(values)` without a
  default is typed `... | undefined`, as it gave `undefined` already. Where
  this gives a type error, give a default, or use `t.required()`.
- `t.enum(['a', 'b'])` is typed `'a' | 'b'` without `as const` (it was
  `string`), and the default must be one of the values.
- `t.required()` makes `loadConfig()` throw when a variable is missing, also
  only in production with `when`. See
  [Required variables](config.md#required-variables).
- `overrideConfig()` throws before `loadConfig()`, and the config it gives is
  frozen.
- The copies of `@devmoods/config` in a process share the config. Install
  one copy anyway (see [Config](config.md)).

### Google login uses a cookie and PKCE

`GoogleAuthProvider` now binds the login to the browser that started it with
a `google_login` cookie, and sends a PKCE `code_challenge` (see
[Google login](auth.md#google-login)). The callback gives `401 Invalid state`
without the cookie, so:

- `redirectUri` must be on the same host as `/google/login`.
- Keep the cookie parser in `before()` on (the default).
- A login started before you deploy fails once. Start it again.

It no longer asks for `access_type=offline`, so users are not asked for
offline access, and Google sends no refresh token. The provider never used it.

### `POST /passwordless/request-token` waits before it answers

Like `POST /reset`, it now takes at least 0.5 s, for known and unknown emails
(see [Unknown emails](auth.md#unknown-emails)). Before, an unknown email
answered faster, so the time told if it had an account. Nothing to change,
but an `onLoginRequest` that sends the email itself can still be slow enough
to tell.

### CSRF token errors have a `code`

The `403` that `csrf()` answers for a missing or bad token now has
`code: 'csrf_token'` in the problem, so `createCsrfFetch()` knows that a new
token can help. A test that matches the whole body needs it. The
cross-origin `403` of `fetch-metadata` has no `code`.

### Less to copy into your app

Nothing breaks, but you can delete some code that the examples had to copy:

- `src/loadEnv.ts`: call `loadEnvFiles()` from `@devmoods/config` in
  `src/config.ts`, before `loadConfig()`. See [Config](config.md). If you
  use `dotenv` only for this, remove it.
- The CSRF token and error messages in the browser: `createCsrfFetch()` and
  `getProblemMessage()` from `@devmoods/express-extras/client`. See
  [CSRF](csrf.md#double-submit) and [Router](router.md#error-messages-in-the-browser).
- `src/setupTests.global.ts`: `setup` from `@devmoods/postgres/vitest/global`
  runs `setupTestTemplate()`. Import the config first:

  ```typescript
  import './config.js';
  export { setup } from '@devmoods/postgres/vitest/global';
  ```

- `generate-api --no-sdk` gives only the types, if you do not use the
  generated client.

### The Faktory worker's `start()` rejects

When the Faktory worker can not start, for example when the server can not be
reached, `start()` now rejects with the error. Before, it logged the error and
called `process.exit(1)`. With `resources.worker()`, `app.start()` and
`withResources()` now stop the resources that started and reject, and log the
error. In a worker script, `await worker.start()` at the top level still ends
the process with exit code 1, but Node prints the error itself: it does not go
through the logger, so not to Sentry. Catch it and log it:

```typescript
import { getLogger } from '@devmoods/express-extras';

try {
  await worker.start();
} catch (error) {
  getLogger('worker').error(error, 'worker failed to start');
  process.exitCode = 1;
}
```

### A metrics adapter that throws no longer reaches your code

`metrics` catches what an adapter throws, and still calls the other adapters.
Before, the error went to the code that recorded the metric, and an error in
`http_request_duration_seconds` could crash the process. The first error of
each adapter is reported with `process.emitWarning()` as a
`MetricsAdapterWarning`. Jobs no longer log `could not record job metrics`.
To log the warnings with your logger, listen for them:

```ts
import { getLogger } from '@devmoods/express-extras';

process.on('warning', (warning) => {
  if (warning.name === 'MetricsAdapterWarning') {
    getLogger('metrics').error(warning, 'metrics adapter failed');
  }
});
```

All copies of `@devmoods/observability` in the process now share the adapters
of `metrics`, so metrics from a library with its own copy reach your adapters.

### `manage show-config` hides secrets

`show-config` now shows `[redacted]` for secret values, also with `--json`
(see [Management commands](management-commands.md)). A script that reads
secrets from its output must add `--reveal`.

### `RedisJobBackend` fences job leases per claim

`RedisJobBackend` now gives each claimed job its own lock ID in a
`<prefix><queue>:locks` hash, and checks it on heartbeat renewals and when a
job finishes. A stalled worker whose reservation was taken back by another
worker no longer extends, completes, retries or fails the job, or frees its
`key`; it logs `job lost its reservation, it can run twice` instead, matching
`PostgresJobBackend`.

- During a rolling deploy, workers still on the old version are not fenced.
- A rollback can leave stale fields in `<prefix><queue>:locks`. They are
  harmless and are cleaned up when the same payload is claimed again.

### Event stream listeners can close subscribers

A subscriber that a listener closes, while a message is given out, gets no more
messages, also not from its own listeners that come after. This is the same in
`MemoryEventStreamBackend`, `PostgresEventStreamBackend` and
`RedisEventStreamBackend`. Before, Postgres and Redis threw a `TypeError` in the
handler of the connection when a listener closed another subscriber of the same
channel, and the memory backend still gave it the message.

### Job workers: finish errors and lost wakeup connections

The model of the job backends in `specs/jobs` found these, or led to them:

- `RedisJobBackend`: when the command that ends a job that was done fails with
  an error that is not a timeout, like a connection that closes, the job is no
  longer finished again as failed. It is logged with `Redis did not confirm
  that the job ended, it can run again`, and it runs again when its lease ends,
  as with `PostgresJobBackend`. Before, it got a retry, or with `retry: 0` it
  went to the failed set. If you look for `redis job worker error` in your logs
  for this, look for the new message. `job succeeded` is only logged when
  Redis confirmed the finish.
- `RedisJobBackend`: `enqueue()` with a `key` sends the wakeup after the job is
  added, and only when it was added.
- `PostgresJobBackend` and `RedisJobBackend`: an idle worker whose `LISTEN` or
  `SUBSCRIBE` connection fails looks for jobs at once, and then polls. Before,
  it could wait up to `idleMs` first.
- A job that throws a value `String()` can not make text of, like
  `Object.create(null)`, or an `Error` whose `stack` is not text, now fails.
  Before, the run never ended as failed, and the job ran again after each
  lease. With Redis, the error could stop the process.

### Config is not read at import

Importing `@devmoods/express-extras` (and `vite/ssr`) no longer reads
`LOG_LEVEL`, so it works before `loadConfig()`. If you import your config
first only to make a Vite plugin, a code generator or a script work, you can
remove that import.

Loggers from `getLogger()`, `createLogger()` and `createLoggerFactory()` now
read `LOG_LEVEL` when they log, not when they are made. A change with `overrideConfig()` applies to
loggers made before it.

### No `dotenv` dependency

`@devmoods/express-extras` no longer depends on `dotenv`. It never used it,
only its tests did. If your app imports `dotenv/config` and does not have
`dotenv` in its own dependencies, it worked only because the package manager
hoisted it. Add `dotenv` to your app, or use `process.loadEnvFile()` from
Node, like the examples (see [Config](config.md)).

### `logger.error()` takes any value

`logger.error()` and `logger.fatal()` now take a `catch` value as it is, and
make it an `Error` if it is not one. Without an error, give the message
first: `logger.error('message', context)`. `logger.error(null, 'message')`
still works. `Logger` is now an interface. See [Logging](logging.md).

### `createFetchRequest()` gives the body after a body parser

`jsonParser()`, `urlencodedParser()` and `rawParser()` (and so `before()`)
now keep the bytes they read. `createFetchRequest()` gives them to the
`Request`, with the `Content-Encoding` undone. Before, the `Request` had no
body when a body parser had read it. If your app put `req.body` back with
`JSON.stringify()`, remove that code, or use `fetchHandler()` (see
[Router and routes](router.md)).

When a streamed SSR page fails, the error is now logged as
`The response stream failed`, not `SSR: the page stream failed`.

### `sentryOptions()` keeps its integrations

In `@devmoods/sentry`, `integrations` given to `initSentry()` or
`sentryOptions()` no longer replace the integrations for profiling, blocked
event loops and route names. They are added to them (see
[Logging](logging.md)). To leave one of them out, give a function that filters
it out.

## 0.84.0

### Query params hidden in the request log

`before()` now logs the values of the `code`, `state`, `token`,
`access_token`, `id_token` and `refresh_token` query params as `[redacted]`,
in the `url` and `query` of the request log. Set `redactQuery` to change the
list (see [Logging](logging.md)).

If your app changes `req.url`, `req.originalUrl` or `req.query` to keep these
out of the log, remove that code. Since 0.83.0, changing `req.url` does not
change `req.query`, so it did not hide the `query` anyway.

### `@devmoods/config` is a peer dependency

`@devmoods/express-extras`, `@devmoods/postgres` and `@devmoods/sentry` no
longer install their own `@devmoods/config`. Add it to the dependencies of
your app, with a version they accept (the package managers warn or fail when
it does not fit):

```sh
pnpm add @devmoods/config
```

Before, an app with another version of `@devmoods/config` got two copies.
`loadConfig()` filled one, and the library read the other, so the app failed
at start with `@devmoods/config: access before init`.

### Trailing slashes

The [router](router.md) now takes at most one trailing slash, like Express 5.
`/b/` still matches `/b`, but `/b//` is a 404. A param, like `:id`, no longer
matches an empty segment, so `/users//` does not match `/users/:id`. Use one
slash in your links.

### No more `@types/express`

`@devmoods/express-extras` no longer installs `@types/cookie-parser` and
`@types/koa-compose`, and so no longer `@types/express`, `@types/koa` and
`@types/qs` either. If your app uses one of these types itself, add the
package to your own dev dependencies.

If your app calls `faktory-worker` itself, for example `worker.use(async (ctx,
next) => {})`, add `@types/koa-compose`. The types of `faktory-worker` need it,
and without it `ctx` and `next` are implicitly `any`. Apps that use Faktory only
through `@devmoods/express-extras` need nothing.

## 0.83.0

### No more `express`

The [router](router.md) is now built on `node:http`.

- Remove `express` and `@types/express` from your dependencies. Import
  `Request`, `Response`, `RequestHandler`, `ErrorRequestHandler`,
  `NextFunction` and `Application` from `@devmoods/express-extras`.
- Replace `mount(app, path, router)` with `app.use(path, router)`, and remove
  `.getRouter()` calls on `TypedRouter`s.
- Replace `res.sendFile(file, opts, cb)` with
  `await sendFile(req, res, file, opts)`, and `express.raw()` with
  `rawParser()`.
- In `@devmoods/sentry`, `Sentry.expressIntegration()` is replaced by
  `devmoodsHttpIntegration()`. `sentryOptions()` sets it up.
- Read [Not like Express 5](router.md#not-like-express-5).

### SSR

`createSsrMiddleware()` is now synchronous, and returns the middleware, not a
`Promise`. Remove `await` before it. Give `ssr.start()` and `ssr.stop()` to
`impress()` as a resource to start before listening, and to close Vite at
shutdown (see [Server-side rendering](ssr.md)).

### Jobs

- `createJobWorker()` and `JobBackend.createWorker()` now return the worker,
  not a promise. Remove `await` before `createJobWorker(...)`
  (`@typescript-eslint/await-thenable` finds it). A custom `JobBackend` must
  return the worker from `createWorker()` too.
- The Faktory worker adds its `SIGTERM` and `SIGINT` listeners in `start()`,
  not when it is made.
- Update the workers before code that adds jobs with a `key`. An older Redis
  worker does not free the key.
- Redis jobs added by older versions have no `job_lag_seconds`.
- Redis jobs that failed with older versions have `lastError: null`.

### Redis connect timeout

`connectRedis()` and `resources.redis()` now give up with the message
`Redis did not connect in <ms> ms`, not `Timed out after <ms> ms`. It is still
a `TimeoutError`. Update code or alerts that match the old message.

## 0.80.0

- `healthCheck()` now has a deadline, `healthCheckTimeoutMs` (default 2
  seconds). Before, it had none.
- A failing `beforeShutdown()` or `onShutdown()` no longer skips the rest of
  the shutdown. It is logged, and the process exits with code 1.
- `createTestClient(app)` with an app no longer opens a port. Pass
  `createServer(app)` for tests that need a real socket, or a port in
  `response.url`.

## 0.79.0

### Auth

- `POST /logout` always redirected before. Now `fetch` and other clients that
  do not ask for HTML get `204`. A client that reads the redirect must go to
  the login page itself, or send `Accept: text/html`.
- `EmailAndPasswordAuthProvider` ends all sessions of a user when the password
  changes. Sessions that were started before the upgrade end too.
- The tokens in `onPasswordResetRequest`, `onEmailVerificationRequest` and
  `onLoginRequest` now have a purpose. If you check them yourself with
  `auth.verifyTemporaryToken`, pass the purpose (see
  [Temporary tokens](auth.md#temporary-tokens)). Tokens that are already sent
  work until they expire.
- Temporary tokens are longer, and the routes take up to 512 characters, not 256. Check your own limits.
- `AUTH_JWT_SECRET` is required. An empty secret throws when a token is made or
  checked. Before, temporary tokens were signed with an empty key.

### CSRF

- Only handlers made with `route()` or `createRouter()` were checked before.
  Now all unsafe requests after `before({ csrf: true })` without a token get
  `403`, before other middleware (like `auth.protect()` or a rate limit) has
  run.
- `csrf({ exempt: true })` on a route came too late to work with this, so it
  throws. Move it to `exempt` in `before()` (see [CSRF](csrf.md)).
- CSRF cookies are now signed with length-prefixed HMAC-SHA256. Cookies from
  older versions are replaced on the next SSR render, or rejected on unsafe
  requests until they are new.
- Cookies with a `__Host-` or `__Secure-` prefix always set `Secure`.

### Other

- **Email:** production sent mail without TLS when the server did not offer
  it. Check that your SMTP server has STARTTLS before you upgrade, or set
  `EMAIL_REQUIRE_TLS=false` (see [Email](email.md)).
- **Client IP:** the default `trustProxy` was `true`. That trusts all of
  `X-Forwarded-For`, so clients could pick their own `req.ip` and get past the
  rate limiter. Apps where a proxy with a public address connects straight to
  the app now see that proxy in `req.ip`, and `req.secure` is false. Add the
  ranges of the proxy to `trustProxy` (see [Client IP](client-ip.md)).
  `trustProxy: true` gives the old behaviour back, but it can be spoofed.
- **Vite:** the default `base` of `defineViteConfig()` was `''`, which gives
  relative asset paths. Pass `base: ''` to get it back.
- **Validation** (`validateSchema`, `validateStandardSchema`): nested issue
  paths are joined with `.` (`"a.b"`), not `,` (`"a,b"`), and issues on the
  root use `"/"`, not `""`. Update clients that read `body.<key>` of `400`
  responses.
- **Errors:** a 4xx error that is safe to show (`expose === true`), like bad
  JSON or a too large body from `body-parser`, now gives its own status as an
  `ApiError`, and is logged at `warn`. Before, it gave `500` and was logged at
  `error`.
- **Status tuples:** a returned `[status, body, headers?]` is only read as a
  status when `status` is an integer from 100 to 599, and `headers` is a plain
  object. Arrays like `[1, 2]` or `[200, 201, 202]` are sent as JSON.
- **Logging:** fields in `context` can no longer overwrite `level`, `name`,
  `message`, `time` or `v`.
- **Slack:** `postMessage()` throws when `dryRun` is `false` and `webhookUrl`
  is empty.
- **Config:** `readEnv.number` gives the default for empty values, and throws
  for values that are not finite numbers. Before, it gave `0` or `NaN`.
- **Signals:** `start()` adds the `SIGTERM` and `SIGINT` handlers, not
  `impress()` or `createExpressServer()`. An app that listens some other way,
  like `app.server.listen()`, gets the Node default on a signal, and
  `onShutdown` does not run. Call `start()`, or `app.terminate()` from your own
  signal handler.

## 0.78.1

- `options.placeholders` in SSR is now a random token for each request, and
  only that token is filled in. `{{ ssr-title }}` and the other `{{ ssr-* }}`
  placeholders in the template are no longer filled in. Render
  `{options.placeholders}` in `<head>` instead.
- Bare `<script>` tags no longer get the CSP nonce. Set
  `nonce={options.nonce}` on them.
- The server logs a warning when the rendered page has no
  `options.placeholders`.

## 0.78.0

Vite and the OpenAPI generator are now optional peer dependencies. Add the ones
you use to your `devDependencies` (see [Vite and build tools](vite.md)).

## 0.77.0

`rateLimit()` needs a `namespace`. Update every call, and deploy the same
policies to all workers. Counters use a new key format, `rate-limit:v2:`, so the
allowances start over. Old counters are not used, and the new clear methods do
not remove them. Drain the old workers when you switch, so old and new quotas
are not used at the same time (see [Rate limiting](rate-limiting.md)).

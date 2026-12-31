# Logging

`getLogger()` writes JSON logs to `stdout`, one line each:

```typescript
const logger = getLogger();

logger.info('hello world', { foo: 'bar', baz: 10 });
// {"level":"info","hostname":"machine.local","pid":43149,"name":"default","message":"hello world","foo":"bar","baz":10,"time":"2024-01-02T17:25:28.610Z","v":1}
```

Fields in the context can not overwrite `level`, `name`, `message`, `time` or
`v`.

Lines below `LOG_LEVEL` are skipped (default `info`). The logger reads
`LOG_LEVEL` when it logs a line, not when it is made, so a module can call
`getLogger()` at the top. Logging before `loadConfig()` throws.

## Context

Each request has its own context, with
[AsyncLocalStorage](https://nodejs.org/api/async_context.html). Add the request
id and the user to all log lines:

```typescript
setGlobalLoggerContext(() => ({
  requestId: useRequestId(),
  currentUser: auth.useCurrentUser()?.id ?? null,
}));
```

## Request logs

`before()` logs `http request` after any auth middleware in `before()` and
`http response` with the status and duration when the response closes.
Both have the full `path` without the query string, even when you mount
`before()` or the router that sends the response. The response line also
covers failures in `before()` and clients that leave early. An unfinished
response has `aborted: true`, no `status` if no headers were sent, and no
`http_request_duration_seconds` metric.

Both lines default to `info`. For a line below the active log level,
`before()` skips preparing the log fields, including redacting the URL.
It also skips reading `req.ip` for a disabled `http request` line, so a
custom `trustProxy` function can get fewer calls.

Raising the log level leaves the duration metric on. For paths excluded
from request logging, like the configured `analyticsScript`, `before()`
skips both lines and the metric.

- `logRequestStart: false` moves the `http request` line to `debug`. At
  `info` you get just the response line.
- `anonymousCookie: false` turns off the `aid` cookie. It is a random id, set
  on every request without one, and read with `useAnonymousSession()`. It
  defaults to `cookies`.
- `redactQuery` lists the query params whose values are logged as
  `[redacted]`, in both `url` and `query`. Names match regardless of case.
  In a URL, `%63ode` matches `code`, and `+` in a name means a space.
  It defaults to `DEFAULT_REDACTED_QUERY_PARAMS`: `code`, `state`, `token`,
  `access_token`, `id_token` and `refresh_token`. A list replaces the
  defaults, so spread them to add to them:

  ```typescript
  before({ redactQuery: [...DEFAULT_REDACTED_QUERY_PARAMS, 'signature'] });
  ```

  They are also hidden inside `next`, where `auth.protect()` puts the page that
  was asked for. The app still gets the values in `req.query`.

For the `query` field of `http request`, `before()` makes one list of name
and value pairs and redacts that list. It copies the arrays it logs for
repeated params, so changing them in the route does not change the log.
This saves work on the parser's objects, which have no prototype. If earlier
middleware replaces `req.query` with an ordinary object, preparing the field
can take longer than before.

Tokens from `auth.createTemporaryToken()`, like the ones in login and password
reset links, are logged as `[redacted]` too, also with `redactQuery: []`. They are
hidden in the `url`, `path`, `query` and `referer` of the request log, in the
`path` that `csrf` logs, and in the messages of the 404 from `notFound()` and the
400 for a path param with a broken `%`. Lines your app logs itself are not
changed.

Other secrets in a path are logged, like an invite code your app makes itself.
Send them in a query param that is in `redactQuery`.

Nothing is hidden in the log of a proxy in front of the app, like nginx. For
Sentry, see [Redacting URLs in Sentry](#redacting-urls-in-sentry).

The defaults may change in the next major version.

## Logger factories

`getLogger()` logs to the default logger factory. `setGlobalLoggerContext()` and
`addDefaultLoggerOutput()` change it for the whole process.

`createLoggerFactory()` makes a factory with its own `outputs`, `level` and
`getContext`. It does not use the global ones, so two can run in one process,
for example in tests. Inside `factory.run(fn)`, all `getLogger()` loggers, also
the ones in the library, use that factory.

Code started there keeps it, like requests to a server that starts listening
inside `run()`. A connection or timer keeps the factory it was made in, so make
the Redis and Postgres clients of each app inside its own `run()`:

```typescript
const logs = createLoggerFactory({
  level: 'debug',
  getContext: () => ({ requestId: useRequestId() }),
});

await logs.run(() => server.start());

logs.getLogger('billing').info('always logs to this factory');
```

A logger made with its own `outputs` or `level` (from `createLogger()`) keeps
them in any factory. Its own `getContext` is added to the one of the factory.

## Errors

`logger.error()` and `logger.fatal()` take the error first, so the outputs
can report it, and log its stack as `err`. A value that is not an `Error`,
like a thrown string, is made one, so a `catch` value can be passed as it is.
Without an error, give the message first:

```typescript
try {
  await chargeCard(order);
} catch (error) {
  logger.error(error, 'Could not charge the card', { orderId: order.id });
}

logger.error('The queue is full', { size: queue.length });
```

A string alone is the message, so a thrown string passed alone is not
reported as an error. Give it a message too.

Use [Sentry](https://sentry.io/) for errors, with `@devmoods/sentry`. Close it
last at shutdown (see [Start, health and shutdown](app.md)).

`initSentry(options)` and `sentryOptions(options)` set up the Sentry
integrations for profiling (`ProfilingIntegration`), blocked event loops
(`ThreadBlocked`), route names (`DevmoodsHttp`) and `fetch` (`NodeFetch`, see
[Webhook URLs](#webhook-urls)). Your `integrations` are added to these, the way
Sentry adds them to its defaults. An array is added after ours, and one with the
same name replaces ours. A function gets the Sentry defaults and ours, and
returns the ones to use. To turn profiling off:

```ts
import { initSentry } from '@devmoods/sentry';

await initSentry({
  integrations: (integrations) =>
    integrations.filter(({ name }) => name !== 'ProfilingIntegration'),
});
```

### Redacting URLs in Sentry

`initSentry()` and `sentryOptions()` replace tokens from
`auth.createTemporaryToken()` and the values of `code`, `state`, `token`,
`access_token`, `id_token` and `refresh_token` query params (also inside
`next`) with `[redacted]`. This runs in `beforeSend`, `beforeBreadcrumb` and
`beforeSendSpan`, and in `beforeSendTransaction` when `traceLifecycle` is
`'static'`. It covers request URLs, query strings, `referer` and `location`
headers, transaction names, span URL and header attributes, and HTTP and
navigation breadcrumbs. The redactor checks each span attribute name without
regard to case and reads only the values of matching attributes.

For a raw query string like `region=Lyngen&sort=price`, the redactor looks
for temporary tokens in one pass. It splits the query into params only if a
name contains `%` or non-ASCII text, or if a listed name or `next` has an
`=` after it. Names match regardless of case.

In console breadcrumbs, only tokens from
`auth.createTemporaryToken()` in `message` and string `arguments` are hidden,
not query params or values inside objects.

Your own `beforeSend`, `beforeBreadcrumb`, `beforeSendSpan` and
`beforeSendTransaction` hooks still run, and receive the redacted event,
breadcrumb or span. `initSentry()` and `sentryOptions()` throw a `TypeError`
when `beforeSendSpan` does not match `traceLifecycle`. Other secrets in a path,
like an invite code your app makes itself, are not hidden. The `redactQuery`
option of `before()` is not used here: hide other query params in your own
hooks.

### Webhook URLs

Sentry records the full path of each `fetch`, as a span and a breadcrumb. The
path of an incoming webhook is a secret, so `initSentry()` and
`sentryOptions()` set up `NodeFetch` to skip these URLs. They get no span and no
breadcrumb:

- `hooks.slack.com` and `hooks.slack-gov.com`
- `/api/webhooks/` and `/api/v<number>/webhooks/` on `discord.com`,
  `discordapp.com` and their subdomains

A webhook on another host, like a proxy of your own, is still recorded. To skip
it too, add `@sentry/node` to your app and give your own `NodeFetch`. It
replaces ours, so list all hosts:

```ts
import { initSentry } from '@devmoods/sentry';
import { nativeNodeFetchIntegration } from '@sentry/node';

await initSentry({
  integrations: [
    nativeNodeFetchIntegration({
      ignoreOutgoingRequests: (url) =>
        ['hooks.slack.com', 'slack-proxy.example.com'].includes(
          new URL(url).hostname,
        ),
    }),
  ],
});
```

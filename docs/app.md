# Start, health and shutdown

Give `impress()` the things the app opens, in the order they start. `start()`
starts them before the app listens. On `SIGTERM` the server is drained, and
they stop in the reverse order. `/health` runs their checks.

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

await app.start();
```

## Resources

An `AppResource` has a `name` and any of these:

- `start()`: in list order, before `onStart()`. When one fails, or `onStart()`
  or `listen` fails, the ones that started are stopped again, and `start()`
  rejects with the same error. A resource that fails to start is also logged
  as `start of <name> failed`. Calling `start()` again does not start them
  twice.
- `healthCheck(type)`: all at the same time, with `healthCheck()`, inside
  `healthCheckTimeoutMs` (default 2 seconds). One that fails gives `503`.
- `beforeShutdown()`: after the `beforeShutdown()` of the app, before the
  server drains. Stop taking new work here, like closing event streams.
- `stop()`: after the server is drained and `onShutdown()`, one at a time.
  With `stopTimeoutMs`, the app goes on when it is not done in time.
  `destroy()` is called when it fails or times out.
- `afterShutdown()`: last, after the `afterShutdown()` of the app.

The shutdown hooks run in reverse list order, and only for resources that
`start()` started. A shutdown hook that fails, of a resource or of the app, is
logged. The rest still run, and the process exits with code 1.

A signal before the app listens does not drain the server or stop the
resources: only the `afterShutdown()` hooks run, of the app and of the
resources that had started, and the process exits. `beforeShutdown()` and
`onShutdown()` do not run. `start()` goes on until the exit: it can start more
resources, call `onStart()` and listen, and when it fails, it still stops the
resources it started.

Ready-made resources:

- `resources.postgres(postgres)` checks with `SELECT 1` and ends the pools.
- `resources.redis(redis)` connects (`connectRedis`), checks with a ping and
  closes (`closeRedis`).
- `resources.worker(worker)` starts and stops a job worker, with a 10 second
  deadline by default.

## Health

`impress()` adds `GET /health/live` and `/health/ready` before your routes.
`/health` is `/health/ready`. It runs `healthCheck(type)` and the checks of the
resources, and gives `503` when one fails, or for `ready` when the app shuts
down. It sets no `aid` cookie and parses no body. It logs the `http request`
line at `debug`, so a probe gives one `http response` line at `info`.

## Signals

`start()` adds the `SIGTERM` and `SIGINT` handlers. An app that listens some
other way, like `app.server.listen()`, gets the Node default on a signal, and
`onShutdown` does not run. Call `start()`, or call `app.terminate()` from your
own signal handler. It exits the process when done.

When the app listens, a signal first makes `/health/ready` answer `503`. The app
then goes on answering requests for `READINESS_PERIOD_MS` (default 0) and one
second more, so a load balancer has time to send them elsewhere. Set it to how
long that takes, like the period of your readiness probe times its failure
threshold. With `NODE_ENV=development` there is no such wait, so `--watch`
restarts the app sooner after a save. Then `beforeShutdown()` runs, and the server
is drained: requests get `GRACE_PERIOD_MS` (default 20 seconds) to finish.

`app.stop()` only stops the server. It leaves the resources open, so tests can
use them.

## Scripts and commands

Code that runs once and ends, like a management command, uses
`withResources(list, fn)`. It starts the list, runs `fn`, and then runs
`beforeShutdown`, `stop` and `afterShutdown`, also when `fn` throws.
`cli.wrap(action, { resources })` does the same for one command:

```typescript
registerManagementCommand((command, cli) => {
  // Connects to Redis only for this command, and closes it after.
  command('seed').action(
    cli.wrap(() => seed(), { resources: [resources.redis(redis)] }),
  );
});

// Ends the pools when the commands are done, also when they fail.
await withResources([resources.postgres(postgres)], () =>
  runManagementCommands(),
);
```

## Deadlines

`withDeadline(task, ms)` rejects with a `TimeoutError` when the task is not done
in time. The task itself goes on. Use it for work that takes no `AbortSignal`:

```typescript
await withDeadline(() => worker.stop(), 10_000).catch((error) =>
  logger.error(error),
);
```

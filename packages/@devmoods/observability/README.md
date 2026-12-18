# @devmoods/observability

Metrics and timers shared by the `@devmoods` packages.

## Metrics

Libraries record metrics on `metrics`, and the app subscribes adapters that
send them somewhere, like `SentryMetricsAdapter` from `@devmoods/sentry`:

```ts
import { metrics } from '@devmoods/observability';
import { SentryMetricsAdapter } from '@devmoods/sentry';

const unsubscribe = metrics.subscribe(new SentryMetricsAdapter());

metrics.increment('signups_total', 1, { plan: 'free' });
metrics.distribution('upload_size_bytes', 1024);
```

- All copies of `@devmoods/observability` in the process share the adapters
  of `metrics`. So metrics recorded by a library with its own copy still reach
  the adapters of the app. A `new Metrics()` has its own adapters.
- An adapter that throws does not stop the other adapters, and the error does
  not reach the code that records the metric. The first error of each adapter
  is reported with `process.emitWarning()`, as a `MetricsAdapterWarning` with
  the error as `cause`. Later errors from the same adapter are not reported,
  also not by other copies of the package.

## Timers

```ts
import { startTimer } from '@devmoods/observability';

const timer = startTimer();
// ...
timer.getDuration(); // seconds
```

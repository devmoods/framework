# Models of the Pub/Sub sessions, the app resources, the stream backpressure and the shared live bus

[Quint](https://quint-lang.org) models of the parts of
`@devmoods/express-extras` and `@devmoods/fate` where things run at the same
time. The Specs workflow checks them; run them by hand.

- `pubsub.qnt`: the shared Pub/Sub sessions, and the properties
- `resources.qnt`: how the app starts and stops its resources, and the
  properties
- `streams.qnt`: `writeChunk()`, how an event stream writes to a slow
  client, see [Stream backpressure](#stream-backpressure)
- `livebus.qnt`: `createSharedLiveBus()` in fate, see
  [The shared live bus](#the-shared-live-bus)
- `pubsub_test.qnt`, `resources_test.qnt`, `streams_test.qnt`,
  `livebus_test.qnt`: runs through known cases, step by step
- `pubsub_traces.qnt` and `check-traces.ts`: check runs of the real code
  against the Pub/Sub model, see [Traces of the code](#traces-of-the-code)
- `resources_traces.qnt` and `check-resources-traces.ts`: the same for the
  resources model, see [Traces of the resources](#traces-of-the-resources)
- `check.sh`: runs the checks

They are part of #238. `streams.qnt` and `livebus.qnt` have no trace check.

## Pub/Sub sessions

`PostgresListenSession` and `RedisSubscribeSession` in
`packages/@devmoods/express-extras/src/channels.ts`, with `createSubscriber()`
and `close()` of `PostgresEventStreamBackend` and `RedisEventStreamBackend`.
All subscribers of a backend share one connection, open while any of them is
open.

### What is in the model

Each step is one thing that can happen next in the event loop:

- user code calls `createSubscriber()`, `subscribe()` with no, one or two
  channels, the `close()` of a subscriber, or `backend.close()`
- a promise that code awaits settles, and the code goes on: `ready` in
  `createSubscriber()`, the `LISTEN` (Postgres, one channel at a time) or the
  `Promise.all()` of the `SUBSCRIBE`s (Redis) in `subscribe()`
- the connection connects, or fails to
- the first command sent on the connection returns: it works, the server
  refuses a `LISTEN` or `SUBSCRIBE`, or (Postgres) the query fails on the
  client, like a timeout
- the connection fails: an `'error'` or `'end'` event

The server is in the model: the channels it listens to on each connection.
Postgres answers the queries of a connection in the order they were sent, and
node-redis does the same with `SUBSCRIBE` and `UNSUBSCRIBE`. It also flags a
channel that is being unsubscribed, so a new `SUBSCRIBE` is sent for it (see
`pub-sub.js` in `@redis/client`).

The backends differ here, and the model has both:

|                                      | Postgres                             | Redis                                                                    |
| ------------------------------------ | ------------------------------------ | ------------------------------------------------------------------------ |
| `subscribe()`                        | one channel at a time                | all channels, then `Promise.all`                                         |
| A failed connect                     | no `onError`; `ready` rejects        | `onError`, and `ready` rejects                                           |
| It connects after the session closed | the client is ended, `ready` rejects | `ready` resolves or rejects; the subscriber is closed, and got `onError` |
| Error events                         | after it connected                   | at once                                                                  |
| A query that fails on the client     | closes the session                   | (a connection error)                                                     |

What it leaves out:

- The messages. A subscriber gets them when the server listens to its
  channel; see `subscribedIsListening`.
- More than one `subscribe()` call of a subscriber at the same time, and
  channels twice in one call.
- `UNLISTEN` and `UNSUBSCRIBE` that fail. Postgres never refuses `UNLISTEN`,
  and the code only logs it.
- A connection that breaks without an event.
- `publish()`, `MemoryEventStreamBackend` and `createEventStream()`.

The bounds are at the top of `pubsub.qnt`: 2 channels, 2 `subscribe()` calls
per subscriber, and:

| Init action      | Backend  | Subscribers | Faults | Sessions | Used by    |
| ---------------- | -------- | ----------- | ------ | -------- | ---------- |
| `simulationInit` | either   | 3           | 2      | 3        | `simulate` |
| `initPostgres`   | Postgres | 2           | 2      | 2        | `verify`   |
| `initRedis`      | Redis    | 2           | 2      | 2        | `verify`   |

TLC checks about 800 000 states for Postgres and 540 000 for Redis, in about
20 seconds each. With 3 subscribers it takes much longer, so only the
random runs have 3.

### Properties

`allInvariants` has all of them:

- `oneOpenSession`: at most one session is open, and it is `backend.session`.
- `openSessionHasSubscribers`: an open session has a subscriber.
- `noLeakedConnections`: the connection of a closed session is closed. One
  that still connects is closed when it has connected.
- `channelsMatchSubscribers`: the `channels` and `listens` maps of a session
  match its open subscribers, and a closed subscriber has no channels.
- `noOrphanedListens`: when the commands sent are done, the server only
  listens to channels that an open subscriber has.
- `subscribedIsListening`: when `subscribe()` resolved, and the subscriber is
  open, the server listens to the channel, and goes on listening. Also when
  the last subscriber of the channel left, and a new one came, before the
  `UNLISTEN` was done.
- `openSubscriberIsConnected`: an open subscriber that `createSubscriber()`
  gave has a connection that is up.
- `errorAtMostOnce`: `onError` is called at most once, and only for a closed
  subscriber.
- `toldWhenLost`: a subscriber that the user did not close is only closed with
  `onError`, or with a `subscribe()` that rejects. So an event stream never
  waits on a subscription that is gone.
- `rejectedIsClosed`: a `createSubscriber()` that rejected leaves no open
  subscriber.

### What it found

The model found no bug in the sessions. Reading the code for it found one in
how they give out messages, which the model leaves out. It is fixed:

- Postgres and Redis: when a listener closed another subscriber of the same
  channel, the session threw a `TypeError` in the `'notification'` or message
  handler of the client, since the closed subscriber had no subscriptions any
  more. It now skips a subscriber that is closed. The memory backend now does
  the same, and a subscriber that a listener closes also gets nothing from its
  own listeners after that one.

### Traces of the code

The trace check runs the express-extras tests that make a backend (the spec
files that name `PostgresEventStreamBackend`, `RedisEventStreamBackend` or
`PostgresJobBackend`), and checks that each backend in them is a run of the
model.

```sh
specs/lifecycle/check.sh traces
```

CI runs it on each push, with `specs/check-traces.sh`, which runs the tests
once for all the trace checks. It needs Postgres, Redis and the packages built,
like the tests. How it works:

1. `channels.ts` publishes each step of the backend and its sessions on the
   `devmoods:express-extras:pubsub` diagnostics channel
   (`pubsubTraceChannel`), with the state before the step: the subscribers,
   the `channels` and `listens` maps of the open session, and how many
   commands it sent. It only does that while the channel has a subscriber.
2. With `PUBSUB_TRACE_DIR` set, the express-extras tests write the steps to
   NDJSON files there (`src/__tests__/traceCollector.ts`).
3. `check-traces.ts` turns each backend into a `run` of the steps in
   `pubsub_traces.qnt`, and runs them with `quint test` (with
   `specs/lib/traces.ts`, like the check of `postgres.transaction()`). Each
   step must be one the model can take. Before each step, the state of the
   model must be the state of the code (`agrees()`), and every property must
   hold. A reply must be for the command at the head of the queue of the
   model.

What it can not check:

- The server: what it listens to. The model has it, and the trace check
  takes that the server answers the commands in the order they were sent.
- A command that is still running when the session closes. The model fails
  it in the step that closes the session, and the code leaves its reply out
  of the trace.
- What the model leaves out (see above). When an `UNLISTEN` or `UNSUBSCRIBE`
  fails, the code adds an `outOfModel` step. A test whose fakes do what the
  servers do not, like answering out of order, or calls `subscribe()` twice
  at once on one subscriber, calls `outOfModel(backend, reason)` from
  `src/__tests__/pubsubOutOfModel.ts`. The check skips these backends, and
  says how many.
- The state after the last step of a backend.
- All 100 runs of the job simulation (`postgresJobs.simulation.spec.ts`) when
  CI runs it: with the traces of the jobs, the simulation does 20.
- The memory backend, backends in other packages or the examples, and a
  backend that a test gets without naming one of those classes.

`fixtures/no-unlisten.ndjson` is the trace of a test when the Postgres
session did not send `UNLISTEN` when the last subscriber of a channel left,
but others stayed. The test passed. The check must fail on it
(`--expect-failure`), so a check that passes everything is found.

When you change the sessions in `channels.ts`, change the model the same
way, and the steps in `pubsub_traces.qnt` when a step changes.

## Resources of the app

`start()` and `onSignal()` of `createExpressServer()` in
`packages/@devmoods/express-extras/src/listen.ts`, with `startResource()` and
`stopResource()` in `resources.ts`. `start()` starts the resources in list
order, calls `onStart()` and listens. When a step fails, the resources that
started are stopped, last first. A signal runs the shutdown hooks and exits.

### What is in the model

Each step is one thing that can happen next in the event loop:

- user code calls `start()`
- a signal comes: `SIGTERM`, `SIGINT` or `terminate()`
- a promise the code awaits settles, and the code goes on to its next
  `await`: `start()` of a resource, `onStart()`, listen (`ctl.start()`),
  `stop()` of a resource (or its deadline), a shutdown hook of the app or of a
  resource, and the delay and the drain of the shutdown

All of them can fail, except the delay and the drain. The drain
(`ctl.stop()`) can fail in the code, but only when `server.close()` gives an
error: when `app.stop()` closed the server already, and `app.stop()` is left
out. `onSignal()` then exits with 1 at once, without `onShutdown()`, the stops
or `afterShutdown()`. A hook that never settles is a run that stops there.

What it leaves out:

- `withResources()`. It does one step at a time, and nothing runs next to
  it, so a model finds nothing that `resources.spec.ts` does not test.
- `start()` when the server listens, or after a signal. An app calls
  `start()` at boot, and again when it failed. So each call in the model is
  the one that starts the resources and adds the signal handlers, and
  `start()` calls only check a retry after a failure. The code for a
  `start()` that finds the resources started is not in it. A `start()` on an
  app that listens calls `onStart()` again, and then fails to listen. If a
  signal comes while it runs, it can listen again after the drain.
- `app.stop()` and `/health`.
- A signal when the handlers are not added: before `start()`, or while
  `start()` rolls back after a failure. Node ends the process at once.
- A `stop()` that times out goes on after its deadline. The model counts it
  as a `stop()` that failed.

The bounds are at the top of `resources.qnt`:

| Init action      | Resources | `start()` calls | Faults | Used by    |
| ---------------- | --------- | --------------- | ------ | ---------- |
| `simulationInit` | 0 to 3    | 3               | 3      | `simulate` |
| `initTlc`        | 3         | 2               | 2      | `verify`   |

### Properties

`allInvariants` has all of them:

- `startedMatchesUp`: the `started` array has the resources that are up, in
  list order.
- `stopOnlyStarted`: `stop()` is only called for a resource whose `start()`
  resolved, once for each. A resource is not started again while it is up.
- `oneStopAtATime`: one `stop()` runs at a time.
- `reverseStopOrder`: when a `stop()` runs, no resource after it in the list
  is up.
- `destroyWhenStopFails`: `destroy()` is called for each `stop()` that failed
  or timed out.
- `startsInOrder`: a resource starts when the ones before it are up.
  `onStart()` and listen run when all are up.
- `hooksOnlyForStarted`: `beforeShutdown()` and `afterShutdown()` of a
  resource run at most once, and only when it had started when the signal
  came.
- `shutdownStopsAll`: after a signal that comes when the app listens, every
  resource is stopped, and each `stop()` is done (or past its deadline),
  before the process exits.
- `exitCodeTells`: the process exits with 1 when a hook or a `stop()` failed,
  and else with 0.

### A signal before the app listens

These do not hold, so they are not in `allInvariants`:

- `allStoppedAtExit`: every resource that started is stopped before the
  process exits.
- `noAfterShutdownDuringStop`: `afterShutdown()` is not called while a
  `stop()` runs.
- `noListenAfterSignal`: the server does not start to listen after a signal.

When the signal comes before the server listens, `onSignal()` skips
`beforeShutdown()`, the drain, `onShutdown()` and the stops. It calls
`afterShutdown()` of the app and of the resources that had started, and
exits. It does not stop `start()`: until the exit, `start()` can start more
resources, call `onStart()` and listen. When `start()` fails, its rollback can
stop a resource while `onSignal()` calls the `afterShutdown()` of it.
`signalBeforeListenTest` and `afterShutdownDuringRollbackTest` in
`resources_test.qnt` go through it.

This is on purpose: `resources.spec.ts` tests it ("a signal before the app
listens skips the stops"). It keeps the old behaviour of `onShutdown()`, which
could wait for connections that `onStart()` still waits for. The process
exits, so its connections close anyway. A clean `stop()` is what is lost: a
job worker that had started cuts off its jobs, and they run again later.

### What it found

The rollback of a failed start, and a shutdown that comes when the app
listens, hold every property. The only gap is the one above.

### Traces of the resources

`check.sh traces` also runs the express-extras tests that make an app (the
spec files that call `impress()` or `createExpressServer()`), and checks that
each app in them is a run of the model. How it works:

1. `listen.ts` publishes each step of `start()` and of the shutdown on the
   `devmoods:express-extras:resources` diagnostics channel
   (`resourcesTraceChannel`), with the state before the step: the `started`
   array, if `starting` is set, the signal handlers, `stopping`, and
   `server.listening`. It only does that while the channel has a subscriber.
2. With `RESOURCES_TRACE_DIR` set, the tests write the steps to NDJSON files
   there (`src/__tests__/traceCollector.ts`).
3. `check-resources-traces.ts` turns each app into a `run` of the steps in
   `resources_traces.qnt`, and runs them with `quint test`. Each step must be
   one the model can take, and before each step the model must have the
   state of the code, and every property must hold. When `start()` goes on,
   it must be after what the model waits for; when the shutdown goes on, it
   must be in the same phase, and at the same resource. The exit code must
   be the one of the model.

What it can not check:

- What the model leaves out (see above). The code adds an `outOfModel` step
  for a `start()` when the handlers are added or the resources started, a
  signal without the handlers, a resource that is twice in the list, and a
  shutdown that fails. The check also skips an app where `start()` is called
  while another `start()` runs. It says how many it skipped.
- The steps after `process.exit()`, which the tests mock, and after
  `app.stop()`. The check ends there.
- The server listens a little before `start()` goes on after `ctl.start()`.
  The model takes both in one step, so while `start()` waits for it, the
  check does not compare `listening`.
- The calls of the hooks of each resource: only the steps say what the code
  called.

`fixtures/resources/stopped-stay-started.ndjson` is the trace of a test when
`stopResources()` stopped a copy of `started`, and emptied it at the end. A
signal while it stopped them would stop them again. The tests passed. The
check must fail on it (`--expect-failure`).

When you change `start()` or `onSignal()` in `listen.ts`, change the model
the same way, and the steps in `resources_traces.qnt` when a step changes.

## Stream backpressure

`writeChunk()` in `packages/@devmoods/express-extras/src/streams.ts`, which
`createEventStream()` uses to write to each client. When `write()` returns
false, the chunks wait in `state.queue` (at most `maxQueue`, the oldest are
dropped) until `'drain'`, and `'close'` drops them.

### What is in the model

Each step is one thing that can happen next in the event loop:

- user code calls `writeChunk()`, and `write()` returns true or false
- user code calls `end()` or `destroy()` (or the client goes away)
- `'drain'`, and `flush()`: each `write()` in its loop returns true or
  false, and it can find the stream ended or destroyed before a chunk
- `'close'`, after `end()` or `destroy()`, and `onClose()`

The stream is in the model like Node has it: `'drain'` only comes after a
`write()` returned false, and not when the stream is ending or destroyed.

What it leaves out: other code that writes to the same stream, the bytes
(only whether the buffer is full), and a stream with `emitClose: false`.
Then the queue stays until the stream is gone, but nothing is written to
it.

The bounds are at the top of `streams.qnt`: 7 `writeChunk()` calls, and
`maxQueue` 0 to 3. TLC checks about 5 000 states, in a second.

### Properties

`allInvariants` has all of them:

- `queueBounded`: the queue has at most `maxQueue` chunks, and none when it
  is 0 or less.
- `noWriteWhenDone`: `write()` is never called on a stream that is ended or
  destroyed.
- `inOrder`: the chunks are written in the order they were given, each at
  most once.
- `queueOnlyWhileDraining`: the queue is empty when it does not drain.
- `drainingIsWoken`: while it drains, a `'drain'` or `'close'` will come,
  and `flush` or `onClose` listens for it. So it never waits for good.
- `noLeakedListeners`: at most one `flush` and one `onClose` listener. When
  it does not drain, no `flush`, and `onClose` only on a stream that is done,
  until `'close'` removes it.
- `cleanAfterClose`: after `'close'`, the queue is empty, it does not
  drain, and its listeners are gone.

### What it found

Nothing: every property holds.

## The shared live bus

`createSharedLiveBus()` in `packages/@devmoods/fate/src/live.ts`: the
subscription it keeps to the event stream backend, made again
`retryDelayMs` after it is lost, and the chain that publishes the events one
at a time. With `start()`, `beforeShutdown()` and `stop()` of its
`AppResource`, and `flush()`.

### What is in the model

Each step is one thing that can happen next in the event loop:

- the app calls `start()`, `beforeShutdown()`, `stop()` or `flush()`, in
  any order, or sends an event
- `createSubscriber()` or `subscribe()` settles, and `connect()` goes on;
  they can fail
- the backend calls `onError`: the connection failed, or
  `backend.close()`. Also while `createSubscriber()` waits, like Redis when
  it can not connect, and `backend.close()` with Postgres.
- the retry timer fires
- the publish of the next event settles
- `flush()` goes on after it waited for `last`

A failed `subscribe()` closes the subscriber, without `onError`, like a
failed `LISTEN`. A `createSubscriber()` that got `onError` can still resolve,
with a closed subscriber, like Redis.

What it leaves out: what the events are, and the messages that come in;
`afterCommit` (an event is sent when `send` is called); the time, so
`stopTimeoutMs`; and the backend itself, which `pubsub.qnt` has.

The bounds are at the top of `livebus.qnt`:

| Init action | App calls | `connect()` calls | Faults | Events | `flush()` calls | Used by               |
| ----------- | --------- | ----------------- | ------ | ------ | --------------- | --------------------- |
| `init`      | 6         | 5                 | 3      | 3      | 3               | `simulate`            |
| `initTlc`   | 4         | 3                 | 2      | 2      | 2               | `verify`, `test` runs |

TLC checks about 1 600 000 states, in about 45 seconds.

### Properties

`allInvariants` has all of them:

- `noLeakedSubscribers`: every subscriber that is open, or being made, is
  `subscriber`, or a `connect()` in flight has it and closes or keeps it.
- `oneSubscription`: at most one subscription: `subscriber`, or one being
  made that is still wanted.
- `subscriberListens`: `subscriber` is open, and its `subscribe()`
  resolved.
- `keepsTrying`: while the bus runs, it is subscribed, it subscribes, or it
  waits to try again. It never gives up.
- `startedRuns`: a `start()` that resolved, with no shutdown since, leaves
  the bus running.
- `releasedAtShutdown`: after `beforeShutdown()` or `stop()`, nothing is
  open, and nothing will be: no `subscriber`, no timer, and a `connect()` in
  flight closes what it makes.
- `errorAtMostOnce`: `onError` is called at most once for each subscriber.
- `flushWaits`: a `flush()` that is done waited for the events sent before it
  was called. `stop()` is one.

### What it found

Three bugs, fixed with tests in
`packages/@devmoods/fate/src/__tests__/live.spec.ts`:

- `stop()` only waited for the events. A failed start (in `app.start()` or
  `withResources()`) only calls `stop()`, so the subscription stayed open,
  and when the backend closed it, the bus subscribed again every
  `retryDelayMs`, for good. `stop()` now also does what `beforeShutdown()`
  does. (`releasedAtShutdown`)
- A `start()`, a shutdown and a `start()` while the first one still
  subscribed: both made a subscription, and the first one was never closed.
  The same with a retry that was in flight at the shutdown. Now a shutdown
  counts up `generation`, and a `connect()` from before it closes what it
  makes, and does not try again. (`noLeakedSubscribers`,
  `oneSubscription`)
- In the same case, when the first `start()` failed, it marked the bus
  stopped, after the second had started it. The second resolved, but the
  bus had no subscription, and did not try again. (`startedRuns`)

Writing the model found one more, which no property checks: `onError` read
`created` before `createSubscriber()` returned it, and threw a
`ReferenceError` when the backend called it while it waited. The error came out of `close()` of the
session, which then stopped before it had closed the other subscribers. With
Postgres, `backend.close()` at that time threw. With Redis, a failed connect
rejected with the `ReferenceError`.

## Run it

```sh
specs/lifecycle/check.sh
```

It uses Quint from npm, with `npx`. The steps, for all the models:

- `typecheck`
- `test`: the runs in the `_test.qnt` files
- `simulate`: random runs, `SAMPLES` of them (100000 by default)
- `verify`: every state that can be reached, with TLC: for each backend, the
  resources, the stream backpressure and the live bus. It needs Java 17 or
  newer. Quint downloads Apalache, which has TLC, the first time.
- `traces`: runs the tests, and checks the backends and the apps in them
  against the models (see [Traces of the code](#traces-of-the-code) and
  [Traces of the resources](#traces-of-the-resources)). Only when you name it.

Run one or more of them with `check.sh test simulate`.

When you change the sessions in `channels.ts`, `start()` and `onSignal()` in
`listen.ts`, `writeChunk()` in `streams.ts`, or `createSharedLiveBus()` in
fate, change the model the same way, and add a run to the test file for a new
case.

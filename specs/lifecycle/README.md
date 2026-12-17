# A model of the shared Pub/Sub sessions

A [Quint](https://quint-lang.org) model of `PostgresListenSession` and
`RedisSubscribeSession` in `packages/@devmoods/express-extras/src/channels.ts`,
with `createSubscriber()` and `close()` of `PostgresEventStreamBackend` and
`RedisEventStreamBackend`. All subscribers of a backend share one connection,
open while any of them is open. The Specs workflow checks it; run it by hand.

- `pubsub.qnt`: the model, and the properties
- `pubsub_test.qnt`: runs through known cases, step by step
- `check.sh`: runs the checks

This is the first part of #238. The stream backpressure in `streams.ts`,
`createSharedLiveBus()` in `@devmoods/fate` and the resources in
`resources.ts` are not in it yet.

## What is in the model

Each step is one thing that can happen next in the event loop:

- user code calls `createSubscriber()`, `subscribe()` with one or two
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

## Properties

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

## Run it

```sh
specs/lifecycle/check.sh
```

It uses Quint from npm, with `npx`. The steps:

- `typecheck`
- `test`: the runs in `pubsub_test.qnt`
- `simulate`: random runs, `SAMPLES` of them (100000 by default)
- `verify`: every state that can be reached, with TLC, for each backend. It
  needs Java 17 or newer. Quint downloads Apalache, which has TLC, the first
  time.

Run one or more of them with `check.sh test simulate`.

When you change the sessions in `channels.ts`, change the model the same way,
and add a run to `pubsub_test.qnt` for a new case.

## What it found

The model found no bug in the sessions. Reading the code for it found one in
how they give out messages, which the model leaves out. It is fixed:

- Postgres and Redis: when a listener closed another subscriber of the same
  channel, the session threw a `TypeError` in the `'notification'` or message
  handler of the client, since the closed subscriber had no subscriptions any
  more. It now skips a subscriber that is closed. The memory backend now does
  the same, and a subscriber that a listener closes also gets nothing from its
  own listeners after that one.

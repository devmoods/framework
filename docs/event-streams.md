# Event streams

Server-sent events, with Redis, Postgres or in-memory Pub/Sub as the backend.
The backends can be swapped.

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

## The schema

The schema is checked at runtime. `publish()` rejects with a `ValidationError`
(from `@devmoods/fetch`) when the message does not match. Each subscriber checks
the messages again before it sends them to the client, because other processes
can publish straight to the Redis or Postgres channel. Invalid messages are
logged as a warning and dropped. Clients get the schema output, so transforms
are applied.

## Listeners

When Redis or Postgres delivers a message, the backend takes one copy of
the channel's subscriber list. It reads each subscriber's listeners in
place when that subscriber's turn starts. A listener added during that
turn waits for the next message. Closing the subscriber stops delivery to
its remaining listeners.

## Memory

`MemoryEventStreamBackend` needs no other service. Channels are local to each
backend instance. Use the same instance to connect more event streams in the
same process. Messages go to the current subscribers, and are not kept.

`backend.publish()` looks up the subscribers by channel. Closing a subscriber
removes it from each of its channels. The backend drops empty channels.

Delivery follows the order in which subscribers finish their first successful
`subscribe()` call. When an existing subscriber joins another channel, the
next publish on that channel sorts its subscribers once.

If a listener adds a channel to an existing subscriber during delivery,
the backend checks the remaining subscribers in order. A subscriber whose
turn is still ahead can receive the message on the new channel. A new
subscriber waits for the next message.

The backend calls each subscriber's listeners without copying the list.
A listener added during its own subscriber's turn waits for the next
message. Closing the subscriber stops delivery to its remaining listeners.

## Redis

`new RedisEventStreamBackend(redis)` shares events between processes. All
subscribers of one backend share one connection from `redis.duplicate()`, open
while at least one subscriber is open. So open streams take one Redis
connection, not one each.

If that connection fails, all its subscribers are closed and get `onError`.
`createEventStream()` then ends the open streams, so clients connect again and
do not miss messages sent while it was down.

## Postgres

`new PostgresEventStreamBackend(postgres)` uses PostgreSQL `LISTEN`/`NOTIFY`,
with an instance from `createPostgres()`. An optional second argument,
`{ namespace: 'my-app' }`, keeps apps that share a database apart. The default
is `events`. Channel names are hashed to fit the PostgreSQL limit for names.

All subscribers of one backend share one connection of its own, from
`postgres.connectClient()`, open while at least one subscriber is open. It is
outside the pool, so open streams never take connections that queries need.

- Listening needs a direct or session-pooled connection. Transaction-pooling
  proxies can not keep `LISTEN` sessions. Give `listenConnectionString` to
  listen somewhere else than `postgres` connects, for example straight to the
  database when queries go through PgBouncer.
- If the listening connection fails, all its subscribers are closed and get
  `onError`. `createEventStream()` then ends the open streams, so clients
  connect again and get a new connection.
- Messages must be smaller than 8000 UTF-8 bytes.
- Messages published inside `postgres.transaction()` are sent only after
  commit, and dropped on rollback. Equal messages in one transaction may be
  combined.
- Messages are not kept for subscribers that are not connected.

See the
[PostgreSQL NOTIFY docs](https://www.postgresql.org/docs/current/sql-notify.html).

## Shutdown

`await eventStream.close()` ends the open streams. Call it in `beforeShutdown`
(see [Start, health and shutdown](app.md)). The shared connection closes with
the last subscriber. `await backend.close()` closes it at once, and rejects new
subscribers after that.

## What `publish()` returns

- Memory: the number of subscribers.
- Redis: the number of backends (connections) that got it.
- Postgres: `undefined`. It has no count.

Do not depend on the count when the backends can be swapped.

# @devmoods/express-extras

> Express evolved: Type-safe routing, elegant transactions, and production-ready patterns for modern Node.js

## ⚠️ Express v5 ⚠️

Due to [internal changes in the router](https://github.com/pillarjs/router/issues/122) used in Express v5 that breaks the ability to generate a full set of routes using the `routes` management command and to generate the OpenAPI spec, this library doesn't officially support Express v5. But in most cases if will work just fine as long as you don't rely on these features.

## Get ready

_Extremely opinionated_ set of utilities for cranking out production-ready Node.js apps in a timely manner. We assume you are using PostgreSQL as the main database, Redis for data you don't want in Postgres and [Faktory](https://contribsys.com/faktory/) for background jobs.

- Only works with [ECMAScript Modules (ESM)](https://nodejs.org/api/esm.html)
- Thin layer on top of [Express](https://expressjs.com) with better support for `async`/`await` and type safety.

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

`MemoryEventStreamBackend` requires no external service. Channels are local to each
backend instance; reuse an instance to connect multiple event streams in the same
process. Messages are delivered to current subscribers and are not retained.
Use `new RedisEventStreamBackend(redis)` to share events across processes.

`new PostgresEventStreamBackend(postgres)` uses PostgreSQL `LISTEN`/`NOTIFY`
with an instance from `createPostgres()`. An optional `{ namespace: 'my-app' }`
second argument isolates applications sharing a database; the default is `events`.
Logical channel names are hashed to fit PostgreSQL's identifier limit.

Each Postgres subscriber holds one dedicated pool connection until closed, so size
the pool for subscribers plus application queries, or use a separate Postgres
instance for streams. Listening requires a direct or session-pooled connection;
transaction-pooling proxies cannot preserve `LISTEN` sessions. Close event streams
before calling `postgres.end()`. A failed listening connection closes that
subscriber; subscriptions must be recreated after a connection failure.

Postgres messages must be smaller than 8000 UTF-8 bytes. Notifications published
inside `postgres.transaction()` are delivered only after commit, and discarded on
rollback; repeated identical notifications in one transaction may be combined.
Messages are not retained for disconnected subscribers. See the
[PostgreSQL NOTIFY documentation](https://www.postgresql.org/docs/current/sql-notify.html).

`publish()` returns the subscriber count for Redis and memory, and `undefined` for
Postgres, which does not provide a count. Consumers should not depend on a count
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

- Delayed/async jobs with [Faktory](https://contribsys.com/faktory/)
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

## Goals

- Time-to-market and top-notch developer experience.

## Non-goals

- Support for multiple different database vendors and job processing systems.

## Example

> See the [example/](./example) folder for a complete example.

## Configure

Put environment variables in `.env` at the application will automatically read those on startup. For test configuration in unit and integrations tests, use `.env.test`.

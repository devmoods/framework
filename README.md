# @devmoods/express-extras

> Express evolved: Type-safe routing, elegant transactions, and production-ready patterns for modern Node.js

An _extremely opinionated_ set of tools for making production-ready Node.js
apps fast. It assumes PostgreSQL as the main database, and Redis for data that
does not belong in Postgres. Background jobs run on PostgreSQL, Redis or
[Faktory](https://contribsys.com/faktory/).

- ESM only, Node 26.
- Its own Connect-compatible router on `node:http`, with Express 5 path syntax,
  `async`/`await` and typed, validated routes. No `express` dependency.
- PostgreSQL with transactions and migrations, in
  [`@devmoods/postgres`](packages/@devmoods/postgres/README.md).
- Start, health checks and graceful shutdown that work well in Kubernetes.
- Auth with email and password, passwordless, Google and passkeys, and CSRF
  protection.
- Jobs, server-sent events, rate limits, cache, email and Slack.
- OpenAPI from the routes, management commands like Django's, server-side
  rendering with Vite.
- JSON logs, request context with `AsyncLocalStorage`,
  [RFC 7807](https://tools.ietf.org/html/rfc7807) errors and
  [Sentry](https://sentry.io/). Follows [The Twelve-Factor App](https://12factor.net/).

## Install

```sh
pnpm add @devmoods/express-extras @devmoods/config
```

Install `@devmoods/config` in your app too. It is a peer dependency, since the
app and the library must share one copy (see [Config](docs/config.md)).

## A small app

```typescript
import {
  before,
  createPostgres,
  createRouter,
  errorHandler,
  impress,
  notFound,
  resources,
  sql,
} from '@devmoods/express-extras';
import { type } from 'arktype';

const postgres = createPostgres();

const app = impress({ resources: [resources.postgres(postgres)] });
app.use(before({ csrf: true }));

const api = createRouter();
app.use('/api/v1', api);

api.put(
  '/posts/:id',
  {
    request: type({ title: 'string' }),
    response: type({ id: 'string', title: 'string' }),
  },
  async (req) => {
    await postgres.query(
      sql`UPDATE posts SET ${sql.spreadUpdate(req.body)} WHERE id = ${req.params.id}`,
    );
    return { id: req.params.id, ...req.body };
  },
);

app.use(notFound());
app.use(errorHandler());

await app.start();
```

## Docs

The app:

- [Router and routes](docs/router.md): paths, validation, responses, Fetch
  handlers, OpenAPI, and how it differs from Express
- [Start, health and shutdown](docs/app.md)
- [Config](docs/config.md)
- [Management commands](docs/management-commands.md)
- [Logging](docs/logging.md)
- [Client IP](docs/client-ip.md)

Security:

- [Auth](docs/auth.md): sessions, passkeys, changing email, unverified accounts
  and temporary tokens
- [CSRF protection](docs/csrf.md)
- [Rate limiting](docs/rate-limiting.md)

Data and work in the background:

- [PostgreSQL](packages/@devmoods/postgres/README.md)
- [Redis](docs/redis.md)
- [Cache](docs/cache.md)
- [Jobs](docs/jobs.md)
- [Event streams](docs/event-streams.md): server-sent events
- [Email and Slack](docs/email.md)

The frontend:

- [Server-side rendering](docs/ssr.md)
- [Vite and build tools](docs/vite.md)
- [Calling the app in the process](docs/app-fetch.md): also for tests

When you upgrade, read [Upgrading](docs/upgrading.md).

The docs follow `main`, and can be ahead of the last release. For the docs of
your version, open its tag, like `@devmoods/express-extras@0.82.0`.

## Packages

| Package                                                                   | What                                                 |
| ------------------------------------------------------------------------- | ---------------------------------------------------- |
| `@devmoods/express-extras`                                                | The main package. The docs above are about this one. |
| [`@devmoods/postgres`](packages/@devmoods/postgres/README.md)             | PostgreSQL: queries, transactions, locks, migrations |
| [`@devmoods/sync-engine`](packages/@devmoods/sync-engine/README.md)       | Offline-first sync between Postgres and the browser  |
| [`@devmoods/fate`](packages/@devmoods/fate/README.md)                     | A fate source for Postgres, and a shared live bus    |
| [`@devmoods/config`](docs/config.md)                                      | Typed config from environment variables              |
| `@devmoods/observability`                                                 | Logs and metrics                                     |
| `@devmoods/sentry`                                                        | Sentry setup                                         |
| [`@devmoods/postgres-admin`](packages/@devmoods/postgres-admin/README.md) | An admin UI for the database, for superusers         |
| [`@devmoods/oxc`](packages/@devmoods/oxc/README.md)                       | Shared Oxlint and Oxfmt config                       |

## Examples

Three complete apps show how it all fits together:

- [examples/cabins](examples/cabins): a site for booking cabins, with
  **server-side rendering**.
- [examples/trips](examples/trips): a trip planner that is **offline-first**,
  with `@devmoods/sync-engine`.
- [examples/dugnad](examples/dugnad): shared work for a housing co-op, with
  the [fate](https://fate.technology) data client, **live updates** and
  `@devmoods/ui`.

## Goals

- Short time to market and a great developer experience.

Not a goal: support for many databases and job systems.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). [Verification](docs/verification.md)
says how the models, property tests, type tests and lint rules check the
framework.

# @devmoods/framework

A TypeScript framework for making production-ready web apps fast, on Node.js
and PostgreSQL. It is _extremely opinionated_: it picks the database, the way
to write routes and the way to run in production, so your app does not have to.

This repo has all the packages, their docs, and three complete example apps.

## What you get

- **Routes** with typed and validated requests, on a fast router of its own.
  OpenAPI comes from the routes.
- **PostgreSQL** with plain SQL, transactions, locks, migrations and types made
  from the database.
- **Login** with password, email code or link, Google and passkeys. CSRF
  protection and rate limits.
- **Background jobs** in PostgreSQL, Redis or
  [Faktory](https://contribsys.com/faktory/).
- **Live updates** with server-sent events, and **offline-first** sync.
- **Server-side rendering** of React with Vite.
- **Ready for Kubernetes**: health checks, graceful shutdown, JSON logs,
  metrics and [Sentry](https://sentry.io/).
- **An admin UI** for the database, and management commands like Django's.

It is ESM only and needs Node 26. An app can run without Redis, but some
features need it, like rate limits.

## Packages

| Package                                                                   | What                                                                           |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| [`@devmoods/express-extras`](#docs)                                       | The server: routes, auth, jobs, events, start, shutdown                        |
| [`@devmoods/postgres`](packages/@devmoods/postgres/README.md)             | PostgreSQL: queries, transactions, locks, migrations                           |
| [`@devmoods/config`](docs/config.md)                                      | Typed config from environment variables                                        |
| [`@devmoods/sync-engine`](packages/@devmoods/sync-engine/README.md)       | Offline-first sync between PostgreSQL and the browser                          |
| [`@devmoods/fate`](packages/@devmoods/fate/README.md)                     | A [fate](https://fate.technology) source for PostgreSQL, and a shared live bus |
| [`@devmoods/postgres-admin`](packages/@devmoods/postgres-admin/README.md) | An admin UI for the database, for superusers                                   |
| [`@devmoods/observability`](packages/@devmoods/observability/README.md)   | Metrics and timers                                                             |
| [`@devmoods/sentry`](packages/@devmoods/sentry/README.md)                 | Sentry setup                                                                   |
| [`@devmoods/oxc`](packages/@devmoods/oxc/README.md)                       | Shared Oxlint and Oxfmt config                                                 |

Start with `@devmoods/express-extras` and `@devmoods/config`. They bring
`@devmoods/postgres` and `@devmoods/observability` with them. Add the others when
you need them.

The name `express-extras` is old. It does not use Express any more, but it has
the path syntax of Express 5, and Connect middleware works.

## Make a small app

You need Node 26, [pnpm](https://pnpm.io) and PostgreSQL. In a new folder:

```sh
echo '{ "type": "module" }' > package.json
pnpm add --allow-build=argon2 --allow-build=bcrypt \
  @devmoods/express-extras @devmoods/config arktype

createdb my_app
psql my_app -c 'CREATE TABLE posts (id serial PRIMARY KEY, title text NOT NULL)'
```

Put the settings in `.env`:

```sh
PORT=4000
POSTGRES_URL=postgresql://localhost:5432/my_app
```

Load the config in `src/config.ts`:

```typescript
import { loadConfig } from '@devmoods/config';
import { config } from '@devmoods/express-extras/config';

loadConfig(config);
```

And make the app in `src/index.ts`:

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
app.use(before({ csrf: { strategy: 'fetch-metadata' } }));

const api = createRouter();
app.use('/api/v1', api);

const Post = type({ id: 'number', title: 'string' });

api.get('/posts', { response: Post.array() }, async () => {
  return await postgres.all<typeof Post.infer>(
    sql`SELECT id, title FROM posts ORDER BY id`,
  );
});

api.post(
  '/posts',
  { request: type({ title: 'string' }), response: Post },
  async (req) => {
    return await postgres.get<typeof Post.infer>(
      sql`INSERT INTO posts (title) VALUES (${req.body.title}) RETURNING id, title`,
    );
  },
);

app.use(notFound());
app.use(errorHandler());

await app.start();
```

Start it. Node runs TypeScript as it is, so there is no build:

```sh
node --env-file=.env --import ./src/config.ts src/index.ts
```

Then try it from another terminal:

```sh
curl localhost:4000/api/v1/posts --json '{"title": "Hello"}'
curl localhost:4000/api/v1/posts
curl localhost:4000/health
```

A real app makes its tables with
[migrations](packages/@devmoods/postgres/README.md#migrations). See the examples.

## Examples

Three complete apps show how it all fits together. Each README says how to run
it.

| App                                | What                              | Shows                                                                                     |
| ---------------------------------- | --------------------------------- | ----------------------------------------------------------------------------------------- |
| [examples/cabins](examples/cabins) | Book a cabin in the mountains     | **Server-side rendering**, Stripe, Faktory jobs, the admin UI                             |
| [examples/trips](examples/trips)   | Plan trips, also without coverage | **Offline-first** with `@devmoods/sync-engine`                                            |
| [examples/dugnad](examples/dugnad) | Share the work in a housing co-op | **Live updates** with fate, passkeys and [`@devmoods/ui`](https://github.com/devmoods/ui) |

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
your version, open its tag, like `@devmoods/express-extras@0.84.0`.

## Goals

- Short time to market and a great developer experience.
- Few choices. Support for many databases and job systems is not a goal.
- Code you can trust. CI needs 100% test coverage in all packages except the
  admin UI. The hard parts, like transactions, jobs and sync, also have formal
  models. See [Verification](docs/verification.md).

## Work on the framework

You need Node 26 and pnpm. The tests also need PostgreSQL, Redis, Faktory and
some databases: see [AGENTS.md](AGENTS.md#testing-and-services).

```sh
pnpm install
pnpm run build # first, since the packages import each other from dist/
pnpm run lint
pnpm run test
```

| Folder                 | What                                                     |
| ---------------------- | -------------------------------------------------------- |
| `packages/@devmoods/*` | The packages. Each has its own version.                  |
| `examples/*`           | The example apps. They are not published.                |
| `docs/`                | The docs, one file per topic                             |
| `specs/`               | Formal models, in [Quint](https://quint-lang.org) and Z3 |

See [CONTRIBUTING.md](CONTRIBUTING.md) for releases and new packages.

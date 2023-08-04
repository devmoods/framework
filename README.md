# @devmoods/express-extras

> Kubernetes-ready utilities for rapid Node.js application development

_Extremely opinionated_ set of utilities for cranking out production-ready Node.js apps in a timely manner.

- Thin layer on top of Express with better support for `async`/`await`
- PostgreSQL with transactions and migrations
- Redis
- Slack notifications
- JSON Schema validation of incoming requests
- Logging with context
- Graceful shutdown
- Read configuration from `.env` files
- Request Context using [AsyncLocalStorage](https://nodejs.org/api/async_context.html)
- [RFC 7807 Problem Details for HTTP APIs](https://tools.ietf.org/html/rfc7807)

## Goals

- Time-to-market

## Non-goals

- _Allow deviating from the chosen path_

## Example

> See the [example/](./example) folder for a complete example.

## Configure

Put environment variables in `.env` at the application will automatically read those on startup. For test configuration in unit and integrations tests, use `.env.test`.

```bash
READINESS_PROBE_MS=0
FORCE_EXIT_TIMEOUT=
SLACK_WEBHOOK_URL=
REDIS_URL=
PGUSER=my_database
PGHOST=localhost
PGPASSWORD=
PGDATABASE=my_database_dev
PGPORT=5432
```

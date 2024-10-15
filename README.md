# @devmoods/express-extras

> Kubernetes-ready utilities for rapid Node.js application development

_Extremely opinionated_ set of utilities for cranking out production-ready Node.js apps in a timely manner. We assume you are using PostgreSQL as the main database, Redis for data you don't want in Postgres and [Faktory](https://contribsys.com/faktory/) for background jobs.

- Only works with [ECMAScript Modules (ESM)](https://nodejs.org/api/esm.html)
- Thin layer on top of [Express](https://expressjs.com) with better support for `async`/`await`
- PostgreSQL with transactions and migrations
- Redis
- Slack (and Discord) client for sending operational notifications
- CLI commands inspired by Django's management commands
- Delayed jobs with [Faktory](https://contribsys.com/faktory/)
- Validation of HTTP requests using [JSON Schema](https://json-schema.org/)s
- Logging helpers to write well-formatted contextual JSON logs to `stdout`
- Request local context using [AsyncLocalStorage](https://nodejs.org/api/async_context.html) (e.g. request ids)
- [RFC 7807 Problem Details for HTTP APIs](https://tools.ietf.org/html/rfc7807) by default
- Works best with the [pnpm](https://pnpm.io/) package manager
- Uses [Sentry](https://sentry.io/) for external error monitoring
- Inspired by [The Twelve-Factor App](https://12factor.net/)
  - Graceful shutdown
  - Read configuration from `.env` files

## Goals

- Time-to-market

## Non-goals

- _Encourage deviating from the chosen path_

## Example

> See the [example/](./example) folder for a complete example.

## Configure

Put environment variables in `.env` at the application will automatically read those on startup. For test configuration in unit and integrations tests, use `.env.test`.

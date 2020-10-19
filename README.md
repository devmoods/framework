# @devmoods/express-extras

> Kubernetes-ready utilities for rapid Node.js application development

_Extremely opinionated_ set of utilities for cranking out Node.js apps in a timely manner.

- Express (with cool helpers for simple async/await)
- PostgreSQL (w/ transactions) + Migrations
- Redis
- Slack Notifications
- JSON Schema validation of incoming requests
- Logging
- Graceful Shutdown
- Read configuration from `.env` files
- Request Context using Continuation-Local-Storage
- [RFC 7807 Problem Details for HTTP APIs](https://tools.ietf.org/html/rfc7807)

## Goals

- Time-to-market

## Non-goals

- Be extremely flexible and configurable

## Example

> See the [example/](./example) folder for a complete example.

```typescript
require('dotenv-safe').config({
  allowEmptyValues: true,
});

import http from 'http';
import express from 'express';
import * as Sentry from '@sentry/node';
import helmet from 'helmet';
import bodyParser from 'body-parser';
import {
  errorHandler,
  validateBody,
  asyncMiddleware,
  listen,
  withRequestContext,
  ApiError,
  createLogger,
  createPostgres,
  getRequestId,
  sql,
} from '@devmoods/express-extras';

const app = express();
const server = http.createServer(app);
const postgres = createPostgres();
const logger = createLogger({
  name: 'example-app',
  getContext() {
    return {
      requestId: getRequestId(),
    };
  },
});
const slack = createSlack({
  webhookUrl: process.env.SLACK_WEBHOOK_URL!,
});

app.set('port', parseInt(process.env.PORT!, 10) || 3000);
app.use(Sentry.Handlers.requestHandler());
app.use(helmet());
app.use(bodyParser.json());
app.use(withRequestContext());

app.get(
  '/posts',
  asyncMiddleware(async () => {
    const posts = await postgres.query('SELECT * FROM posts LIMIT 10');
    return posts;
  })
);

app.post(
  '/posts',
  validateBody({
    type: 'object',
    properties: {
      title: {
        type: 'string',
        minLength: 3,
      },
      content: {
        type: 'string',
        minLength: 3,
      },
    },
    required: ['title', 'content'],
  }),
  route(async ({ body: { title, content } }) => {
    const post = { title, content };

    await postgres.insert(
      sql`INSERT INTO posts (title, content) VALUES (${title}, ${content})`
    );

    slack.postMessage(`New post created with title ${title}`);

    return [201, post];
  })
);

app.use((req, res, next) => {
  next(NotFound());
});

app.use(
  Sentry.Handlers.errorHandler({
    shouldHandleError(error) {
      return true;
    },
  })
);

app.use(
  errorHandler({
    onError(error) {
      if (error instanceof ApiError && error.status < 500) {
        logger.warn(error.message, { error });
      } else {
        logger.error(error);
      }
    },
  })
);

listen(server, {
  port: app.get('port'),
  logger,
  async onShutdown() {
    await Promise.all([redis.end(), postgres.end()]);
  },
});
```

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

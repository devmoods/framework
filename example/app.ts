import http from 'http';

import * as Sentry from '@sentry/node';
import * as Tracing from '@sentry/tracing';
import express from 'express';
import helmet from 'helmet';

import {
  ApiError,
  NotFound,
  bodyParser,
  createLogger,
  createPostgres,
  createRedis,
  createSlack,
  errorHandler,
  getRequestId,
  route,
  sql,
  validateBody,
  withRequestContext,
} from '../src';

export const app = express();
export const server = http.createServer(app);

Sentry.init({
  dsn: process.env.SENTRY_DSN,
  integrations: [
    new Sentry.Integrations.Http({ tracing: true }),
    new Tracing.Integrations.Express({ app }),
  ],
  tracesSampleRate: 1.0,
});

export const logger = createLogger({
  name: 'example-app',
  getContext() {
    return {
      requestId: getRequestId(),
    };
  },
});

export const postgres = createPostgres({
  onError: (err) => {
    logger.error(err);
  },
});

export const redis = createRedis({
  onError: (err) => {
    logger.error(err);
  },
});

export const slack = createSlack({
  webhookUrl: process.env.SLACK_WEBHOOK_URL,
});

app.set('port', parseInt(process.env.PORT!, 10) || 3000);
app.use(Sentry.Handlers.requestHandler());
app.use(Sentry.Handlers.tracingHandler());
app.use(helmet());
app.use(bodyParser.json());
app.use(withRequestContext());

app.get(
  '/',
  route(async () => {
    const posts = await postgres.all<{ title: string }>(
      sql`SELECT * FROM posts`
    );

    return [200, posts];
  })
);

app.post(
  '/posts',
  validateBody({
    type: 'object',
    properties: {
      title: { type: 'string', minLength: 3 },
      content: { type: 'string', minLength: 3 },
    },
    required: ['title', 'content'],
  }),
  route(async ({ body: { title, content } }) => {
    const post = await postgres.transaction(async (query) => {
      const result = await query.first<{
        id: number;
        title: string;
        content: string;
      }>(sql`
        INSERT INTO posts (title, content)
        VALUES (${title}, ${content})
        RETURNING *
      `);

      return result;
    });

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
      if (error instanceof ApiError && error.status && error.status < 500) {
        logger.warn(error.message, { error });
      } else {
        logger.error(error);
      }
    },
  })
);

export async function onShutdown() {
  await Promise.all([redis.end(), postgres.end()]);
}

import http from 'http';

import * as Sentry from '@sentry/node';
import bodyParser from 'body-parser';
import express from 'express';
import helmet from 'helmet';

import {
  ApiError,
  asyncMiddleware,
  createLogger,
  createPostgres,
  createRedis,
  createSlack,
  errorHandler,
  getRequestId,
  listen,
  sql,
  validateBody,
  withRequestContext,
} from '.';

const app = express();
const server = http.createServer(app);
const postgres = createPostgres({ onError: () => {} });
const redis = createRedis({ onError: () => {} });
const logger = createLogger({
  name: 'example-app',
  getContext() {
    return {
      requestId: getRequestId(),
    };
  },
});
const slack = createSlack({
  webhookUrl: process.env.SLACK_WEBHOOK_URL,
});

app.set('port', parseInt(process.env.PORT!, 10) || 3000);
app.use(Sentry.Handlers.requestHandler());
app.use(helmet());
app.use(bodyParser.json());
app.use(withRequestContext());

app.get(
  '/',
  asyncMiddleware(async () => {
    const posts = await postgres.query<{ title: string }>(
      'SELECT * FROM posts'
    );

    logger.info('returned a bunch of posts');

    return [200, posts];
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
  asyncMiddleware(async ({ body }) => {
    const { title, content } = body;
    const post = { title, content };

    await postgres.insert(
      sql`INSERT INTO posts (title, content) VALUES (${title}, ${content})`
    );

    slack.postMessage(`New post created with title ${title}`);

    return [201, post];
  })
);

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

listen(server, {
  port: app.get('port'),
  logger,
  async onShutdown() {
    await Promise.all([redis.end(), postgres.end()]);
  },
});

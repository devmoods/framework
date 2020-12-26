import http from 'http';

import express from 'express';

import {
  ApiError,
  NotFound,
  createLogger,
  createPostgres,
  createRedis,
  createSlack,
  envPort,
  errorHandler,
  initSentry,
  postMiddlewares,
  preMiddlewares,
  route,
  sql,
  validateBody,
} from '../src';

export const app = express();
export const server = http.createServer(app);

initSentry(app);

export const logger = createLogger({ name: 'example-app' });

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

export const slack = createSlack();

app.set('port', envPort());
app.use(preMiddlewares());

app.get(
  '/',
  route(async () => {
    const posts = await postgres.all<{ title: string }>(
      sql`SELECT * FROM posts`
    );

    logger.info('Hello World');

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

app.use(postMiddlewares());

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

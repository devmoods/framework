import {
  BadRequest,
  before,
  createDocsRouter,
  createExpressServer,
  errorHandler,
  extractAccessTokenFromRequest,
  getLogger,
  notFound,
  route,
  sql,
  validateBody,
  validateQuery,
  generateCsrfToken,
  csrf,
} from '@devmoods/express-extras';
import { createSsrMiddleware } from '@devmoods/express-extras/vite/ssr';
import { delay, snakeToCamelCase } from '@devmoods/fetch';
import express from 'express';

import { auth, sendEmailVerification } from './auth.js';
import { pingJob, postSlackMessageJob } from './jobs.js';
import { postgres, redis, redisCache } from './setup.js';
import { createUser } from './users.js';

export const app = express();

const logger = getLogger();

app.set('trust proxy', true);
app.use(before({ cookies: true, csrf: false }));
app.use('/docs', createDocsRouter(app, { version: 1 }));
app.use('/auth', auth.createRouter());

app.get(
  '/csrf',
  route((req, res) => {
    return { token: generateCsrfToken(req, res) };
  }),
);

app.get(
  '/admin',
  auth.middleware({ isAuthorized: (u) => u.isSuperUser }),
  route(() => {
    return { message: 'Secret' };
  }),
);

app.get(
  '/api/posts',
  auth.middleware(false),
  validateQuery({
    type: 'object',
    properties: {
      limit: { type: 'integer', maximum: 50, minimum: 1 },
    },
  }),
  route(async (req) => {
    const limit = Number(req.query.limit);

    const posts = await redisCache.wrap(`posts/${limit}`, 5000, async () => {
      await delay(300);
      return postgres.all<{ title: string }>(sql`
        SELECT id, title, content
        FROM posts
        ORDER BY id DESC
        LIMIT ${limit}
      `);
    });

    return posts.map(snakeToCamelCase);
  }),
);

app.post(
  '/api/users',
  validateBody({
    type: 'object',
    properties: {
      email: { type: 'string', minLength: 3 },
      password: { type: 'string', minLength: 8 },
    },
    required: ['email', 'password'],
  }),
  route<{ email: string; password: string }>(async (req) => {
    const { email, password } = req.body;
    const user = await createUser({
      email,
      password,
    });

    await sendEmailVerification(user);

    logger.info('user created', { email });

    return [201, auth.useCurrentUser()];
  }),
);

app.post(
  '/api/posts',
  validateBody({
    type: 'object',
    properties: {
      title: { type: 'string', minLength: 3 },
      content: { type: 'string', minLength: 3 },
    },
    required: ['title', 'content'],
  }),
  route(async ({ body: { title, content } }) => {
    const post = await postgres.transaction(async (tx) => {
      const result = await tx.get<{
        id: number;
        title: string;
        content: string;
      }>(sql`
        INSERT INTO posts (title, content)
        VALUES (${title}, ${content})
        RETURNING id, title, content
      `);

      return result;
    });

    await postSlackMessageJob.delay({
      message: `New post created with title ${title}`,
    });

    return [201, snakeToCamelCase(post)];
  }),
);

app.put(
  '/api/posts/:id',
  route(async () => {
    return 200;
  }),
);

app.delete(
  '/api/posts/:id',
  route(async () => {
    return 204;
  }),
);

/**
 * This endpoint does not enforce CSRF protection.
 */
app.post(
  '/api/internal',
  csrf({ excempt: true }),
  route(() => {
    return 200;
  }),
);

app.get(
  '/auth-header',
  route(async (req) => {
    try {
      return [
        200,
        {
          token: extractAccessTokenFromRequest(req),
        },
      ];
    } catch (error: any) {
      throw BadRequest(`invalid token: ${error.message}`);
    }
  }),
);

app.get(
  '/text-plain',
  route(async () => {
    return [
      200,
      'Hello World',
      { 'Content-Type': 'text/plain', 'X-Foo': 'bar' },
    ];
  }),
);

export async function createServer() {
  const onShutdown = async () => {
    await Promise.all([redis.quit(), postgres.end()]);
  };

  const healthCheck = async () => {
    await Promise.all([
      redis.ping(),
      postgres.query('SELECT 1'),
      pingJob.delay(),
    ]);
  };

  const server = createExpressServer(app, {
    onShutdown,
    healthCheck,
  });

  const ssr = await createSsrMiddleware();
  app.use(ssr);
  app.use(notFound());
  app.use(errorHandler());

  return {
    app,
    async start() {
      await redis.connect();
      await server.start();
    },
  };
}

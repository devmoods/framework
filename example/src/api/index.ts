import {
  before,
  createDocsRouter,
  createExpressServer,
  errorHandler,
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
import { snakeToCamelCase } from '@devmoods/fetch';
import express from 'express';

import { auth, sendEmailVerification } from './auth.js';
import { pingJob, postSlackMessageJob } from './jobs.js';
import { postgres, redis } from './setup.js';
import { createUser, filterUser } from './users.js';

export const app = express();

const logger = getLogger();

app.set('trust proxy', true);

// Enable CSRF protection
app.use(before({ csrf: true }));

// Set the current user on all requests
app.use(auth.middleware(false));

app.use('/api/docs', createDocsRouter(app, { version: 1 }));
app.use('/api/auth', auth.createRouter());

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
    const limit = Number(req.query.limit ?? '10');

    const posts = await postgres.all<{ title: string }>(sql`
      SELECT id, title, content
      FROM posts
      ORDER BY id DESC
      LIMIT ${limit}
    `);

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
      name: { type: 'string', minLength: 3 },
    },
    required: ['email', 'password'],
  }),
  route<{ email: string; password: string; name?: string | null }>(
    async (req) => {
      const { email, password, name } = req.body;
      const user = await createUser({
        email,
        password,
        name: name ?? '',
      });

      await sendEmailVerification(user);

      logger.info('user created', { email });

      return [201, auth.useCurrentUser()];
    },
  ),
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
    const user = auth.useCurrentUser();
    const post = await postgres.transaction(async (tx) => {
      const result = await tx.get<{
        id: number;
        title: string;
        content: string;
      }>(sql`
        INSERT INTO posts ${sql.spreadInsert({
          title,
          content,
          user_id: user?.id,
        })}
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
  validateBody({
    type: 'object',
    properties: {
      title: { type: 'string', minLength: 3 },
      content: { type: 'string', minLength: 3 },
    },
    required: ['title', 'content'],
  }),
  route(async ({ params, body: { title, content } }) => {
    const post = await postgres.transaction(async (tx) => {
      const result = await tx.get<{
        id: number;
        title: string;
        content: string;
      }>(sql`
        UPDATE posts SET ${sql.spreadUpdate({ title, content })}
        WHERE id = ${params.id}
        RETURNING id, title, content
      `);

      return result;
    });

    return [200, snakeToCamelCase(post)];
  }),
);

app.delete(
  '/api/posts/:id',
  route(async ({ params }) => {
    await postgres.transaction(async (tx) => {
      await tx.query(sql`DELETE FROM posts WHERE id = ${params.id}`);
    });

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
    return 418;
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

  const ssr = await createSsrMiddleware({
    async getInitialData() {
      const user = auth.useCurrentUser();
      return {
        user: user ? filterUser(user) : undefined,
      };
    },
  });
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

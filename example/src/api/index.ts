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
  createEventStream,
  jsonParser,
  withTransaction,
} from '@devmoods/express-extras';
import { createSsrMiddleware } from '@devmoods/express-extras/vite/ssr';
import { snakeToCamelCase } from '@devmoods/fetch';
import { type } from 'arktype';
import express from 'express';

import { auth, sendEmailVerification } from './auth.js';
import { pingJob, postSlackMessageJob } from './jobs.js';
import { postgres, redis } from './setup.js';
import { createStripeWebhookRouter } from './stripe.js';
import {
  router as subscriptionsRouter,
  updateStripeSubscription,
} from './subscriptions.js';
import { createUser, filterUser } from './users.js';
import { type DB } from '../types/db.js';
export const app = express();

const logger = getLogger();

app.set('trust proxy', true);

app.use(
  before({
    // Enable CSRF protection
    csrf: true,
    // Disable default JSON parsing for the stripe webhooks, enabled for /api below
    json: false,
  }),
);

// Set the current user on all requests
app.use(auth.before());

app.use(
  '/webhooks/stripe',
  createStripeWebhookRouter({
    onEvent(customerId) {
      return updateStripeSubscription(customerId);
    },
  }),
);

app.use('/api', jsonParser());

app.use('/api/docs', createDocsRouter(app, { version: 1 }));
app.use('/api/auth', auth.createRouter());
app.use('/api/subscriptions', subscriptionsRouter);

app.get(
  '/csrf',
  route((req, res) => {
    return { token: generateCsrfToken(req, res) };
  }),
);

app.get(
  '/admin',
  auth.isAuthorized((u) => u.isSuperuser),
  route(() => {
    return { message: 'Secret' };
  }),
);

const eventStream = createEventStream<'reviews' | `user:${string}`>(redis);

app.get(
  '/api/updates',
  eventStream.sse({
    channels() {
      const user = auth.useCurrentUser();
      const publicChannels = ['reviews'];
      return user ? [...publicChannels, `user:${user.id}`] : publicChannels;
    },
  }),
);

app.get(
  '/api/reviews',
  validateQuery({
    type: 'object',
    properties: {
      limit: { type: 'integer', maximum: 50, minimum: 1 },
    },
  }),
  route(async (req) => {
    const limit = Number(req.query.limit ?? '10');

    const reviews = await postgres.all<
      Pick<DB['reviews'], 'id' | 'title' | 'content'>
    >(sql`
      SELECT id, title, content
      FROM reviews
      ORDER BY id DESC
      LIMIT ${limit}
    `);

    return reviews.map(snakeToCamelCase);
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
  withTransaction(postgres),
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

const reviewBody = type({
  title: 'string>=3',
  content: 'string>=3',
});

type ReviewBody = typeof reviewBody.infer;

app.post(
  '/api/reviews',
  validateBody(reviewBody),
  route<ReviewBody>(async (req) => {
    const { title, content } = req.body;
    const user = auth.useCurrentUser();
    const review = await postgres.transaction(async () => {
      const result = await postgres.get<
        Pick<DB['reviews'], 'id' | 'title' | 'content'>
      >(sql`
        INSERT INTO reviews ${sql.spreadInsert({
          title,
          content,
          user_id: user?.id,
        })}
        RETURNING id, title, content
      `);

      return result;
    });

    await postSlackMessageJob.delay({
      message: `New review created with title ${title}`,
    });

    await eventStream.publish('reviews', { type: 'reviewsUpdated' });
    return [201, snakeToCamelCase(review)];
  }),
);

app.put(
  '/api/reviews/:id',
  validateBody(reviewBody),
  route<ReviewBody, {}, {}, 'id'>(async (req) => {
    const { title, content } = req.body;
    const id = req.params.id;
    const review = await postgres.transaction(async () => {
      const result = await postgres.get<
        Pick<DB['reviews'], 'id' | 'title' | 'content'>
      >(sql`
        UPDATE reviews SET ${sql.spreadUpdate({ title, content })}
        WHERE id = ${id}
        RETURNING id, title, content
      `);

      return result;
    });

    await eventStream.publish('reviews', { type: 'reviewsUpdated' });
    return [200, snakeToCamelCase(review)];
  }),
);

app.delete(
  '/api/reviews/:id',
  route<{}, {}, {}, 'id'>(async ({ params }) => {
    await postgres.transaction(async () => {
      await postgres.query(sql`DELETE FROM reviews WHERE id = ${params.id}`);
    });

    await eventStream.publish('reviews', { type: 'reviewsUpdated' });
    return 204;
  }),
);

/**
 * This endpoint does not enforce CSRF protection.
 */
app.post(
  '/api/internal',
  csrf({ exempt: true }),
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

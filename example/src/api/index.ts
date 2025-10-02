import {
  before,
  createDocsRouter,
  createExpressServer,
  errorHandler,
  notFound,
  route,
  generateCsrfToken,
  createRouter,
  withTimeout,
  connectRedis,
  stopRedis,
} from '@devmoods/express-extras';
import { createSsrMiddleware } from '@devmoods/express-extras/vite/ssr';
import express from 'express';

import { auth } from './auth.js';
import { pingJob } from './jobs.js';
import { router as reviewsRouter } from './reviews.js';
import { eventStream, postgres, redis } from './setup.js';
import { createStripeWebhookRouter } from './stripe.js';
import {
  router as subscriptionsRouter,
  updateStripeSubscription,
} from './subscriptions.js';
import { router as usersRouter, filterUser } from './users.js';

export async function createServer(enableVite: boolean = true) {
  const app = express();

  app.set('trust proxy', true);

  app.use(
    '/webhooks/stripe',
    before({ json: false }),
    createStripeWebhookRouter({
      onEvent(customerId) {
        return updateStripeSubscription(customerId);
      },
    }),
  );

  app.use(before({ csrf: true }));

  const api = createRouter();
  app.use('/api/v1', api.getRouter());

  api.use('/auth', auth.createRouter());
  api.use('/users', usersRouter.getRouter());
  api.use('/docs', createDocsRouter(app, { version: 1 }));
  api.use('/subscriptions', subscriptionsRouter.getRouter());
  api.use('/reviews', reviewsRouter.getRouter());

  api.get(
    '/updates',
    {},
    eventStream.sse({
      getIdFromMessage() {
        return crypto.randomUUID();
      },
      channels() {
        const user = auth.useCurrentUser();
        const publicChannels = ['reviews'];
        return user ? [...publicChannels, `user:${user.id}`] : publicChannels;
      },
    }),
  );

  app.get(
    '/csrf',
    route((req, res) => {
      return { token: generateCsrfToken(req, res) };
    }),
  );

  app.get(
    '/admin',
    auth.protect((u) => u.isSuperuser),
    route(() => {
      return { message: 'Secret' };
    }),
  );

  const onStart = async () => {
    await connectRedis(redis, true);
  };

  const beforeShutdown = async () => {
    await eventStream.close();
  };

  const onShutdown = async () => {
    await Promise.allSettled([stopRedis(redis, 5000), postgres.end()]);
  };

  const healthCheck = async () => {
    await Promise.all([
      withTimeout(redis.ping(), 1000),
      postgres.query('SELECT 1'),
      pingJob.delay(),
    ]);
  };

  const server = createExpressServer(app, {
    onStart,
    beforeShutdown,
    onShutdown,
    healthCheck,
  });

  if (enableVite) {
    const ssr = await createSsrMiddleware({
      async getInitialData() {
        const user = auth.useCurrentUser();
        return {
          user: user ? filterUser(user) : undefined,
        };
      },
    });
    app.use(ssr);
  }
  app.use(notFound());
  app.use(errorHandler());

  return server;
}

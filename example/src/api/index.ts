import {
  before,
  createDocsRouter,
  errorHandler,
  notFound,
  route,
  generateCsrfToken,
  createRouter,
  withTimeout,
  impress,
} from '@devmoods/express-extras';
import { createSsrMiddleware } from '@devmoods/express-extras/vite/ssr';
import { admin } from '@devmoods/postgres-admin';
import { closeSentry, sentryErrorHandler } from '@devmoods/sentry';

import { auth } from './auth.js';
import { pingJob, processStripeWebhookJob } from './jobs.js';
import { router as reviewsRouter } from './reviews.js';
import { eventStream, postgres, redis } from './setup.js';
import { createStripeWebhookRouter } from './stripe.js';
import { router as subscriptionsRouter } from './subscriptions.js';
import { router as usersRouter, filterUser } from './users.js';

export async function createServer(enableVite: boolean = true) {
  const onStart = async () => {
    await withTimeout(() => redis.connect(), 10000);
  };

  const beforeShutdown = async () => {
    await eventStream.close();
  };

  const onShutdown = async () => {
    await Promise.allSettled([
      withTimeout(() => redis.close(), 5000).catch(() => redis.destroy()),
      postgres.end(),
    ]);
  };

  const afterShutdown = async () => {
    await closeSentry();
  };

  const healthCheck = async () => {
    await Promise.all([
      withTimeout(() => redis.ping(), 1000),
      postgres.query('SELECT 1'),
      pingJob.delay(),
    ]);
  };

  const app = impress({
    trustProxy: true,
    onStart,
    beforeShutdown,
    onShutdown,
    afterShutdown,
    healthCheck,
  });

  app.use(
    '/webhooks/stripe',
    before({ json: false }),
    createStripeWebhookRouter({
      async onEvent(event) {
        await processStripeWebhookJob.delay(event);
      },
    }),
  );

  app.use(before({ csrf: true, auth }));

  app.use(
    '/superadmin',
    auth.protect((u) => u.isSuperuser),
    admin({
      postgres,
      basename: '/superadmin',
      uiOptions: {
        title: 'Super admin',
      },
    }),
  );

  const api = createRouter();
  app.use('/api/v1', api.getRouter());

  api.use('/auth', auth.createRouter());
  api.use('/users', usersRouter.getRouter());
  // @ts-expect-error something is up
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
  app.use(sentryErrorHandler());
  app.use(errorHandler());

  return app;
}
